const Subscription = require('../models/subscription/Subscription');
const Payment = require('../models/subscription/Payment');
const User = require('../models/auth/User');
const { provisionPaidCompany } = require('../services/companyProvisioning.service');
const UserManagement = require('../models/user-management/User');

const nextSubId = async () => {
  const lastSub = await Subscription.findOne({ sub_id: { $regex: /^SUB-\d+$/ } })
    .sort({ createdAt: -1 });
  const lastNumber = lastSub ? parseInt(lastSub.sub_id.split('-')[1], 10) : 0;
  return `SUB-${String(lastNumber + 1).padStart(3, '0')}`;
};

const nextInvoiceNumber = async () => {
  const paymentCount = await Payment.countDocuments();
  return `INV-${String(paymentCount + 1).padStart(3, '0')}`;
};

// Activates `plan` for `computers` computers for `userId` after a verified payment (or a staff change when
// no payment is passed). Keeps the subscription and the user's `plan` field in
// sync, because device limits read the latter.
//
// Safe to run again for the same gateway payment: the subscription remembers
// the transaction that last extended it and a payment is recorded once per
// transaction, so a retry after a failure finishes whatever was left without
// adding a second month or a second invoice.
const activatePlan = async ({ userId, plan, computers, payment }) => {
  const now = new Date();
  const count = plan.name === 'free' ? 1 : Math.max(1, Number(computers) || plan.minComputers || 1);
  const userPlan = { plan: plan.name, computers: count };

  let subscription = await Subscription.findOne({ user: userId }).sort({ createdAt: -1 });
  if (!subscription) {
    subscription = new Subscription({ sub_id: await nextSubId(), user: userId, startDate: now });
  }

  const recorded = payment?.transactionId
    ? await Payment.findOne({ transactionId: payment.transactionId, status: 'success' })
    : null;
  const alreadyApplied = Boolean(recorded)
    || (payment?.transactionId && subscription.lastTransactionId === payment.transactionId);
  if (alreadyApplied) {
    await UserManagement.updateOne({ _id: userId }, { $set: userPlan });
    const paymentRecord = recorded || await recordPayment({ userId, subscription, plan, count, payment, now });
    if (plan.name !== 'free') await provisionPaidCompany(await User.findById(userId));
    return { subscription, payment: paymentRecord };
  }

  // Renewing the same paid plan early extends from its current end date, so
  // the customer doesn't lose the days they already paid for.
  const isEarlyRenewal = String(subscription.plan) === String(plan._id)
    && (subscription.computers || 1) === count
    && subscription.status === 'active'
    && subscription.nextRenewalDate > now;
  const nextRenewalDate = new Date(isEarlyRenewal ? subscription.nextRenewalDate : now);
  if (plan.price === 0) {
    nextRenewalDate.setFullYear(nextRenewalDate.getFullYear() + 100);
  } else {
    nextRenewalDate.setMonth(nextRenewalDate.getMonth() + 1);
  }

  Object.assign(subscription, {
    plan: plan._id,
    computers: count,
    amount: Math.round(plan.price * count * 100) / 100,
    status: 'active',
    nextRenewalDate,
    cancelledAt: null,
    pausedAt: null,
    renewalReminderSent: false,
    graceUntil: null,
    ...(payment?.transactionId ? { lastTransactionId: payment.transactionId } : {}),
  });
  await subscription.save();

  await UserManagement.updateOne({ _id: userId }, { $set: userPlan });

  const paymentRecord = await recordPayment({ userId, subscription, plan, count, payment, now });

  if (plan.name !== 'free') {
    await provisionPaidCompany(await User.findById(userId));
  }

  return { subscription, payment: paymentRecord };
};

const recordPayment = async ({ userId, subscription, plan, count, payment, now }) => {
  let paymentRecord = null;
  if (payment?.pendingRecordId) {
    // A payment the gateway held as pending has now completed: finish that record.
    paymentRecord = await Payment.findByIdAndUpdate(
      payment.pendingRecordId,
      {
        $set: {
          subscription: subscription._id,
          invoiceNumber: await nextInvoiceNumber(),
          amount: payment.amount,
          status: 'success',
          planName: plan.name,
          computers: count,
          paidAt: now,
        },
      },
      { returnDocument: 'after' }
    );
  } else if (payment) {
    paymentRecord = await Payment.create({
      user: userId,
      subscription: subscription._id,
      invoiceNumber: await nextInvoiceNumber(),
      amount: payment.amount,
      status: 'success',
      paymentMethod: payment.method,
      transactionId: payment.transactionId,
      planName: plan.name,
      computers: count,
      isTest: Boolean(payment.isTest),
      paidAt: now,
    });
  }
  return paymentRecord;
};

module.exports = { activatePlan, nextSubId };
