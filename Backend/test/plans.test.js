const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');

// Set before the first request so the test-account switch is on for this file.
process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_fake_test_mode';
process.env.TEST_ACCOUNT_EMAILS = 'someone@else.test, USER@test.local';

const { getStripe, isTestAccount } = require('../src/utils/stripe');
const Payment = require('../src/models/subscription/Payment');
const PaymentClaim = require('../src/models/subscription/PaymentClaim');
const Subscription = require('../src/models/subscription/Subscription');
const UserManagement = require('../src/models/user-management/User');
const Plan = require('../src/models/subscription/Plan');
const { activatePlan } = require('../src/utils/planActivation');
const { getDeviceLimit } = require('../src/utils/planLimits');

// Stripe is faked (no network). Live and test mode are separate clients, as in
// production, so each records what was sent to it.
const fake = (client) => {
  const state = { created: [], sessions: new Map() };
  client.checkout.sessions.create = async (params) => {
    state.created.push(params);
    return { id: `cs_${state.created.length}`, url: 'https://checkout.stripe.test/x' };
  };
  client.checkout.sessions.retrieve = async (id) => {
    if (!state.sessions.has(id)) throw Object.assign(new Error('No such session'), { statusCode: 404 });
    return state.sessions.get(id);
  };
  return state;
};
const live = fake(getStripe());
const testMode = fake(getStripe({ test: true }));

const paidSession = (id, userId, { planName, computers, amount }) => ({
  id, status: 'complete', payment_status: 'paid', currency: 'usd', amount_total: amount,
  payment_intent: `pi_${id}`, client_reference_id: userId, metadata: { userId, planName, computers: String(computers) },
});

let t;
before(async () => { t = await startTestServer(); });
after(async () => { await t.close(); });
beforeEach(async () => {
  for (const state of [live, testMode]) { state.created = []; state.sessions.clear(); }
  await Payment.deleteMany({});
  await PaymentClaim.deleteMany({});
  await activatePlan({ userId: t.ids.user, plan: await Plan.findOne({ name: 'free' }) });
});

const as = (token) => (method, path, body) => t.request(method, path, { token, body });
const account = async (id = t.ids.user) => UserManagement.findById(id).lean();

test('the tier and the total follow the number of computers', async () => {
  const admin = as(t.tokens.admin); // not a test account → live Stripe
  // Asking for Home with 4 computers is the Family tier at $30 each, whichever Home tier was named.
  assert.equal((await admin('POST', '/payments/stripe/checkout', { planName: 'home-starter', computers: 4 })).status, 200);
  const [session] = live.created;
  assert.equal(session.line_items[0].quantity, 4);
  assert.equal(session.line_items[0].price_data.unit_amount, 3000);
  assert.deepEqual([session.metadata.planName, session.metadata.computers], ['home-family', '4']);

  // Paying for one computer does not buy four.
  live.sessions.set('cs_short', paidSession('cs_short', t.ids.admin, { planName: 'home-family', computers: 4, amount: 3000 }));
  assert.equal((await admin('POST', '/payments/stripe/confirm', { sessionId: 'cs_short' })).status, 400);

  live.sessions.set('cs_full', paidSession('cs_full', t.ids.admin, { planName: 'home-family', computers: 4, amount: 12000 }));
  const paid = await admin('POST', '/payments/stripe/confirm', { sessionId: 'cs_full' });
  assert.equal(paid.status, 200);
  assert.deepEqual(
    [paid.body.subscription.planName, paid.body.subscription.planLabel, paid.body.subscription.computers, paid.body.subscription.amount],
    ['home-family', 'NVT Essentials Family', 4, 120],
  );
  const user = await account(t.ids.admin);
  assert.deepEqual([user.plan, user.computers, getDeviceLimit(user)], ['home-family', 4, 4]);
  const payment = await Payment.findOne({ transactionId: 'pi_cs_full' }).lean();
  assert.deepEqual([payment.amount, payment.computers, payment.isTest], [120, 4, false]);

  // Put the admin back on the staff plan for the other test files.
  await activatePlan({ userId: t.ids.admin, plan: await Plan.findOne({ name: 'enterprise' }) });
});

test('only plans on sale can be bought', async () => {
  const user = as(t.tokens.user);
  const checkout = (body) => user('POST', '/payments/stripe/checkout', body);
  const custom = await checkout({ planName: 'business-solo', computers: 11 });
  assert.equal(custom.status, 400);
  assert.match(custom.body.message, /contact us/i);
  assert.equal((await checkout({ planName: 'home-starter', computers: 6 })).status, 400); // Home stops at 5
  assert.equal((await checkout({ planName: 'home-starter', computers: 0 })).status, 400);
  assert.equal((await checkout({ planName: 'home-starter', computers: 1.5 })).status, 400);
  assert.equal((await checkout({ planName: 'enterprise' })).status, 400); // no longer sold
  assert.equal((await checkout({ planName: 'free' })).status, 400);
  assert.equal((await user('POST', '/payments/paypal/create-order', { planName: 'business-custom' })).status, 400);
  assert.equal(live.created.length + testMode.created.length, 0);
});

test('support time: 1 hour for Home, 2 hours per computer pooled for Business', async () => {
  const usage = async () => (await as(t.tokens.user)('GET', '/user-subscriptions/my')).body.data.supportUsage;
  await activatePlan({ userId: t.ids.user, plan: await Plan.findOne({ name: 'home-family' }), computers: 5 });
  assert.equal((await usage()).allowedMinutes, 60);
  await activatePlan({ userId: t.ids.user, plan: await Plan.findOne({ name: 'business-team' }), computers: 3 });
  assert.equal((await usage()).allowedMinutes, 360);
});

test('a test account pays in Stripe test mode and is kept out of revenue', async () => {
  assert.equal(isTestAccount('user@test.local'), true);
  assert.equal(isTestAccount('admin@test.local'), false);
  const user = as(t.tokens.user);

  assert.equal((await user('POST', '/payments/stripe/checkout', { planName: 'business-team', computers: 2 })).status, 200);
  assert.equal(live.created.length, 0, 'nothing is sent to live Stripe for a test account');
  assert.equal(testMode.created[0].line_items[0].price_data.unit_amount, 7500); // same price as everyone else

  testMode.sessions.set('cs_t', paidSession('cs_t', t.ids.user, { planName: 'business-team', computers: 2, amount: 15000 }));
  assert.equal((await user('POST', '/payments/stripe/confirm', { sessionId: 'cs_t' })).status, 200);
  assert.deepEqual([(await account()).plan, (await account()).computers], ['business-team', 2]);
  assert.equal((await Payment.findOne({ transactionId: 'pi_cs_t' }).lean()).isTest, true);

  const overview = await as(t.tokens.admin)('GET', '/payments/admin');
  assert.equal(overview.body.payments[0].isTest, true);
  assert.equal(overview.body.totals.received.amount, 0);
});

test('a test-mode payment cannot activate an ordinary account', async () => {
  // The session exists only in test mode; an ordinary account is looked up in live mode.
  testMode.sessions.set('cs_sneak', paidSession('cs_sneak', t.ids.admin, { planName: 'home-starter', computers: 1, amount: 4500 }));
  const res = await as(t.tokens.admin)('POST', '/payments/stripe/confirm', { sessionId: 'cs_sneak' });
  assert.equal(res.status, 404);
  assert.equal((await Subscription.countDocuments({ user: t.ids.admin, lastTransactionId: 'pi_cs_sneak' })), 0);

  // Without a test key configured, nobody is a test account.
  const key = process.env.STRIPE_TEST_SECRET_KEY;
  delete process.env.STRIPE_TEST_SECRET_KEY;
  assert.equal(isTestAccount('user@test.local'), false);
  process.env.STRIPE_TEST_SECRET_KEY = key;
});

test('payment pages get the PayPal client id from the server', async () => {
  const res = await t.request('GET', '/payments/config');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { paypalClientId: process.env.PAYPAL_CLIENT_ID || null, cardEnabled: true });
  // Nothing else (no secret) is in the response: deepEqual above lists every field.
});

test('card checkout returns to the site the customer is on, and a Stripe key error does not sign them out', async () => {
  const res = await fetch(`${t.baseUrl}/payments/stripe/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t.tokens.admin}`, Origin: process.env.FRONTEND_URL },
    body: JSON.stringify({ planName: 'home-starter' }),
  });
  assert.equal(res.status, 200);
  assert.ok(live.created[0].success_url.startsWith(`${process.env.FRONTEND_URL}/user/billingsubscriptions?stripe_session=`));

  // Stripe rejecting the API key (401) must not reach the browser as 401.
  const retrieve = getStripe().checkout.sessions.retrieve;
  getStripe().checkout.sessions.retrieve = async () => { throw Object.assign(new Error('Invalid API Key provided'), { statusCode: 401 }); };
  const confirm = await as(t.tokens.admin)('POST', '/payments/stripe/confirm', { sessionId: 'cs_any' });
  getStripe().checkout.sessions.retrieve = retrieve;
  assert.equal(confirm.status, 502);
});
