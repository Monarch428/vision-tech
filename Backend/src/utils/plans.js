const Plan = require('../models/subscription/Plan');

// The NVT Essentials price list. This is the single source: it is written to
// the Plan collection when the server starts (syncPlans), and every price shown
// or charged is read from there. Prices are per computer, per month, in USD.
const HOME_FEATURES = [
  'Remote monitoring and management',
  'Antivirus',
  'File backup',
  '1 hour of remote support per month',
];
const BUSINESS_FEATURES = [
  'Remote monitoring and management',
  'Antivirus',
  'File backup',
  '2 hours of remote support per computer per month, pooled across your business',
];

const PLAN_CATALOGUE = [
  { name: 'free', label: 'Free', category: null, price: 0, minComputers: 1, maxComputers: 1, features: ['1 computer', 'Self-help tools'] },

  { name: 'home-starter', label: 'NVT Essentials Starter', category: 'home', price: 45, minComputers: 1, maxComputers: 1, features: HOME_FEATURES },
  { name: 'home-duo', label: 'NVT Essentials Duo', category: 'home', price: 40, minComputers: 2, maxComputers: 2, features: HOME_FEATURES },
  { name: 'home-family', label: 'NVT Essentials Family', category: 'home', price: 30, minComputers: 3, maxComputers: 5, features: HOME_FEATURES },

  { name: 'business-solo', label: 'NVT Essentials Business Solo', category: 'business', price: 85, minComputers: 1, maxComputers: 1, features: BUSINESS_FEATURES },
  { name: 'business-team', label: 'NVT Essentials Business Team', category: 'business', price: 75, minComputers: 2, maxComputers: 5, features: BUSINESS_FEATURES },
  { name: 'business-office', label: 'NVT Essentials Business Office', category: 'business', price: 65, minComputers: 6, maxComputers: 10, features: BUSINESS_FEATURES },
  { name: 'business-custom', label: 'NVT Essentials Business Custom', category: 'business', price: 0, minComputers: 11, maxComputers: null, custom: true, features: BUSINESS_FEATURES },
];

// Plans sold before this price list. They can no longer be bought, but accounts
// still on them keep working with the limits they were sold with.
const LEGACY_DEVICE_LIMITS = { pro: 5, enterprise: Infinity };

const httpError = (status, message) => Object.assign(new Error(message), { status });

const syncPlans = async () => {
  for (const plan of PLAN_CATALOGUE) {
    await Plan.updateOne(
      { name: plan.name },
      { $set: { custom: false, billingCycle: 'monthly', ...plan } },
      { upsert: true }
    );
  }
};

const planLabel = (plan) => {
  if (!plan) return '';
  const name = typeof plan === 'string' ? plan : plan.name;
  const label = (typeof plan === 'object' && plan.label) || PLAN_CATALOGUE.find((p) => p.name === name)?.label;
  return label || String(name || '').replace(/^./, (c) => c.toUpperCase());
};

const isOnSale = (plan) => Boolean(plan?.category) && !plan.custom && plan.price > 0;

// Works out what a customer is buying. `planName` says Home or Business (any
// tier of it will do) and `computers` picks the tier, so the price can never
// disagree with the number of computers. Without `computers` the named tier's
// smallest size is used.
const resolvePurchase = async (planName, computers) => {
  const named = await Plan.findOne({ name: String(planName || '').toLowerCase() });
  if (!named?.category) throw httpError(400, 'Choose a valid paid plan');

  const count = computers === undefined || computers === null || computers === ''
    ? named.minComputers
    : Number(computers);
  if (!Number.isInteger(count) || count < 1) throw httpError(400, 'Enter the number of computers to cover');

  const plan = await Plan.findOne({
    category: named.category,
    minComputers: { $lte: count },
    $or: [{ maxComputers: null }, { maxComputers: { $gte: count } }],
  });
  if (!plan) throw httpError(400, 'Choose a valid paid plan');
  if (!isOnSale(plan)) {
    throw httpError(400, `${planLabel(plan)} is priced individually. Please contact us for a quote.`);
  }
  return { plan, computers: count, total: Math.round(plan.price * count * 100) / 100 };
};

module.exports = { PLAN_CATALOGUE, LEGACY_DEVICE_LIMITS, syncPlans, planLabel, isOnSale, resolvePurchase };
