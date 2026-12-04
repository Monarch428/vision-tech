const Subscription = require('../../models/subscription/Subscription');
const { claim, complete, release, FULFILMENT_RECOVERY_MS } = require('../../utils/paymentClaims');
const { sendReceipt } = require('../../utils/paymentNotifications');
const UserManagement = require('../../models/user-management/User');
const { activatePlan } = require('../../utils/planActivation');
const { getStripe, isTestAccount, toCents } = require('../../utils/stripe');
const { resolvePurchase, planLabel } = require('../../utils/plans');
const systemLogger = require('../../utils/systemLogger');
const notifyStaff = require('../../utils/notifyStaff');
const { recordExternalRefund } = require('../../utils/refunds');
const { markOnboardingPaid } = require('../../utils/onboarding');

// Stripe Checkout (one payment per plan period, like PayPal). The price is the
// plan's price per computer times the number of computers, both from the Plan
// collection; a plan is activated only for a Checkout Session that
// Stripe itself reports as paid, either when the customer returns (confirm) or
// via the signed webhook. Whichever arrives first fulfils it; the other is a no-op.

const httpError = (status, message) => Object.assign(new Error(message), { status });

const subscriptionShape = (sub) => ({
  _id: sub._id,
  sub_id: sub.sub_id,
  user: sub.user,
  planName: sub.plan?.name,
  planLabel: planLabel(sub.plan),
  computers: sub.computers || 1,
  status: sub.status,
  startDate: sub.startDate,
  endDate: sub.cancelledAt || null,
  nextRenewalDate: sub.nextRenewalDate,
  amount: sub.amount,
  graceUntil: sub.graceUntil || null,
});

const currentSubscription = async (userId) => {
  const sub = await Subscription.findOne({ user: userId }).sort({ createdAt: -1 }).populate('plan', 'name price');
  return sub ? subscriptionShape(sub) : null;
};

// Verifies a Checkout Session and activates its plan exactly once.
// `test` marks a session paid in Stripe's test mode by a test account.
const fulfilCheckoutSession = async (session, { expectedUserId, test = false } = {}) => {
  const userId = session.metadata?.userId || session.client_reference_id;
  const planName = session.metadata?.planName;

  if (expectedUserId && String(userId) !== String(expectedUserId)) {
    throw httpError(403, 'This payment belongs to a different user.');
  }
  if (session.status !== 'complete' || session.payment_status !== 'paid') {
    throw httpError(402, `Payment not completed (status: ${session.payment_status}).`);
  }

  const { plan, computers, total } = await resolvePurchase(planName, session.metadata?.computers);
  if (session.currency !== 'usd' || session.amount_total < toCents(total)) {
    throw httpError(400, `Paid amount ${session.amount_total} ${session.currency} does not match plan ${planName}.`);
  }

  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  const key = `stripe:${paymentIntentId || session.id}`;

  if (!(await claim(key, userId, { recoverAfterMs: FULFILMENT_RECOVERY_MS }))) {
    return { alreadyProcessed: true, subscription: await currentSubscription(userId) };
  }

  try {
    const { payment } = await activatePlan({
      userId,
      plan,
      computers,
      payment: { amount: session.amount_total / 100, method: 'stripe', transactionId: paymentIntentId || session.id, isTest: test },
    });
    await systemLogger({
      type: 'success', action: 'STRIPE_PAYMENT_FULFILLED', user: userId,
      details: `Stripe checkout ${session.id} paid${test ? ' (test mode)' : ''} — ${plan.name} x${computers} activated, invoice ${payment.invoiceNumber}`,
      module: 'payments',
    });
    sendReceipt(payment); // best effort, not awaited
    await markOnboardingPaid(userId, plan);
    await complete(key);
    return { alreadyProcessed: false, subscription: await currentSubscription(userId), payment };
  } catch (error) {
    await release(key); // let a retry (webhook or confirm) try again
    throw error;
  }
};

// POST /api/payments/stripe/checkout { planName, computers } → { url }
const createCheckoutSession = async (req, res) => {
  try {
    let purchase;
    try {
      purchase = await resolvePurchase(req.body.planName, req.body.computers);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    const { plan, computers, total } = purchase;

    // Send the customer back to the site they are paying from: the request's
    // origin, which CORS has already checked against the allowed list.
    // FRONTEND_URL is the fallback for requests without one.
    const appUrl = (req.get('origin') || process.env.FRONTEND_URL || '').replace(/\/$/, '');
    if (!appUrl) return res.status(500).json({ message: 'FRONTEND_URL is not configured' });

    // New customers pay from the onboarding page and return to it.
    const returnPath = req.body.returnTo === 'onboarding' ? '/onboarding' : '/user/billingsubscriptions';

    const user = await UserManagement.findById(req.user.id).select('email').lean();
    const test = isTestAccount(user?.email);
    const session = await getStripe({ test }).checkout.sessions.create({
      mode: 'payment',
      client_reference_id: String(req.user.id),
      customer_email: user?.email,
      metadata: { userId: String(req.user.id), planName: plan.name, computers: String(computers) },
      line_items: [{
        quantity: computers,
        price_data: {
          currency: 'usd',
          unit_amount: toCents(plan.price),
          product_data: { name: planLabel(plan), description: 'Per computer, for one month' },
        },
      }],
      success_url: `${appUrl}${returnPath}?stripe_session={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}${returnPath}?stripe_cancelled=1`,
    });

    await systemLogger({
      type: 'info', action: 'STRIPE_CHECKOUT_CREATED', user: req.user?._id, userEmail: req.user?.email,
      details: `Stripe checkout ${session.id}${test ? ' (test mode)' : ''} — ${plan.name} x${computers} $${total}`, module: 'payments', ipAddress: req.ip,
    });
    res.json({ url: session.url });
  } catch (error) {
    await systemLogger({
      type: 'error', action: 'STRIPE_CHECKOUT_ERROR', user: req.user?._id, userEmail: req.user?.email,
      details: error.message, module: 'payments', ipAddress: req.ip,
    });
    res.status(error.status || 500).json({ message: `Could not start card payment: ${error.message}`, error: error.message });
  }
};

// POST /api/payments/stripe/confirm { sessionId } — called when the customer
// returns from Stripe; the server asks Stripe for the session's real status.
const confirmCheckoutSession = async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId || !/^cs_/.test(sessionId)) return res.status(400).json({ message: 'sessionId is required' });

    const user = await UserManagement.findById(req.user.id).select('email').lean();
    const test = isTestAccount(user?.email);
    const session = await getStripe({ test }).checkout.sessions.retrieve(sessionId);
    const result = await fulfilCheckoutSession(session, { expectedUserId: req.user.id, test });
    res.json({ success: true, ...result });
  } catch (error) {
    // Stripe's own status is not passed on as ours: its 401 (a rejected API key)
    // would look like an expired login and sign the customer out.
    const status = error.status || (error.statusCode === 404 ? 404 : error.statusCode ? 502 : 500);
    await systemLogger({
      type: 'error', action: 'STRIPE_CONFIRM_ERROR', user: req.user?._id, userEmail: req.user?.email,
      details: error.message, module: 'payments', ipAddress: req.ip,
    });
    res.status(status).json({ message: error.message });
  }
};

// POST /api/payments/stripe/webhook — raw body; authenticated by Stripe's signature.
const handleWebhook = async (req, res) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(503).send('Stripe webhook secret not configured');

  let event;
  try {
    event = getStripe().webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
  } catch (error) {
    return res.status(400).send(`Webhook signature verification failed: ${error.message}`);
  }

  try {
    const object = event.data.object;
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        if (object.payment_status === 'paid') await fulfilCheckoutSession(object);
        break;
      case 'charge.refunded':
        // Full refunds made in the Stripe Dashboard (portal refunds are already recorded).
        if (object.refunded && object.payment_intent) {
          // Newer API versions don't embed refunds in the charge; look the latest one up.
          const refundReference = object.refunds?.data?.[0]?.id
            || (await getStripe().refunds.list({ payment_intent: object.payment_intent, limit: 1 })).data[0]?.id
            || null;
          await recordExternalRefund({ transactionId: object.payment_intent, refundReference });
        }
        break;
      case 'charge.dispute.created':
        await systemLogger({
          type: 'error', action: 'STRIPE_DISPUTE_CREATED', module: 'payments',
          details: `Dispute ${object.id} on ${object.payment_intent}: $${(object.amount / 100).toFixed(2)} (${object.reason})`,
        });
        await notifyStaff({
          subject: 'Stripe dispute opened',
          html: `<p>A customer opened a dispute (${object.reason}) for $${(object.amount / 100).toFixed(2)}.</p>
            <p>Payment: ${object.payment_intent}. Respond in the Stripe Dashboard before the deadline.</p>`,
        });
        break;
      case 'charge.dispute.closed':
        // Lost: the bank returned the money to the customer, so treat it like a refund.
        if (object.status === 'lost') {
          await recordExternalRefund({
            transactionId: object.payment_intent, refundReference: object.id, reason: `Dispute lost (${object.reason})`,
          });
        }
        await systemLogger({
          type: object.status === 'lost' ? 'error' : 'success', action: 'STRIPE_DISPUTE_CLOSED', module: 'payments',
          details: `Dispute ${object.id} on ${object.payment_intent} closed: ${object.status}`,
        });
        await notifyStaff({
          subject: `Stripe dispute ${object.status}`,
          html: `<p>The dispute on payment ${object.payment_intent} ($${(object.amount / 100).toFixed(2)}) was closed: <strong>${object.status}</strong>.</p>
            ${object.status === 'lost' ? '<p>The payment is marked refunded and the customer moved to the Free plan.</p>' : ''}`,
        });
        break;
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed':
        await systemLogger({
          type: 'info', action: event.type === 'checkout.session.expired' ? 'STRIPE_CHECKOUT_EXPIRED' : 'STRIPE_PAYMENT_FAILED',
          user: object.metadata?.userId || null, module: 'payments',
          details: `Stripe checkout ${object.id} (${object.metadata?.planName || 'plan'}) ${event.type.split('.').pop().replace(/_/g, ' ')}`,
        });
        break;
      default:
        break;
    }
    res.json({ received: true });
  } catch (error) {
    await systemLogger({
      type: 'error', action: 'STRIPE_WEBHOOK_ERROR', details: `${event.type} ${event.id}: ${error.message}`, module: 'payments',
    });
    // 4xx = permanent problem with this event (don't retry); 5xx = let Stripe retry.
    res.status(error.status && error.status < 500 ? 200 : 500).json({ received: true, error: error.message });
  }
};

module.exports = { createCheckoutSession, confirmCheckoutSession, handleWebhook, fulfilCheckoutSession };
