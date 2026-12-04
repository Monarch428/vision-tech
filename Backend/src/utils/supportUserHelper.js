const SupportRequest = require('../models/support/SupportRequest'); // ⚠️ CONFIRM this matches your actual model path

/**
 * Returns support usage stats for a user in the current billing cycle.
 * @param {ObjectId|string} userId
 * @param {Object} subscription  - populated Subscription doc (plan must be populated)
 * @returns {{ usedMinutes, allowedMinutes, remainingMinutes, isEnterprise }}
 */
const getSupportUsage = async (userId, subscription) => {
  const planName = subscription.plan?.name?.toLowerCase() || '';
  const isEnterprise = planName === 'enterprise';

  // Home plans: 1 hour a month for the account. Business plans: 2 hours a
  // month per computer, pooled. ('pro' and 'enterprise' are plans no longer sold.)
  const category = subscription.plan?.category || planName.split('-')[0];
  let allowedMinutes;
  if (category === 'home') allowedMinutes = 60;
  else if (category === 'business') allowedMinutes = 120 * (subscription.computers || 1);
  else {
    switch (planName) {
      case 'free':       allowedMinutes = 60;       break;
      case 'pro':        allowedMinutes = 600;      break;
      case 'enterprise': allowedMinutes = Infinity; break;
      default:           allowedMinutes = 0;
    }
  }

  // Hours do not roll over: count only the current monthly period, which ends
  // on the renewal date.
  const now = new Date();
  let cycleStart = subscription.startDate || new Date(0);
  if (category === 'home' || category === 'business') {
    const periodStart = new Date(subscription.nextRenewalDate);
    do periodStart.setMonth(periodStart.getMonth() - 1); while (periodStart > now);
    if (periodStart > cycleStart) cycleStart = periodStart;
  }

  // Sum the duration (minutes) of every ticket/session this user has had
  // in the current billing cycle. Tickets filed without a call attached
  // default to duration: 0 and simply don't add to the total.
  const requests = await SupportRequest.find({
    user: userId,
    createdAt: { $gte: cycleStart },
  }).select('duration');

  const usedMinutes = requests.reduce(
    (total, r) => total + Number(r.duration || 0),
    0
  );

  const remainingMinutes = isEnterprise
    ? 'Unlimited'
    : Math.max(0, allowedMinutes - usedMinutes);

  return {
    usedMinutes,
    allowedMinutes: isEnterprise ? 'Unlimited' : allowedMinutes,
    remainingMinutes,
    isEnterprise,
  };
};

module.exports = { getSupportUsage };