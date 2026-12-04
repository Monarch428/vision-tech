const Stripe = require('stripe');

// Lazily created so the app (and tests) start without Stripe configured.
let client = null;
let testClient = null;

const isStripeConfigured = () => Boolean(process.env.STRIPE_SECRET_KEY);

// Test accounts: the emails listed in TEST_ACCOUNT_EMAILS pay through Stripe's
// test mode (STRIPE_TEST_SECRET_KEY), where Stripe's published test cards work
// and no money moves. Everyone else always uses the live key, so there is no
// card number or request that lets a real customer skip payment.
const isTestAccount = (email) => {
  if (!process.env.STRIPE_TEST_SECRET_KEY || !email) return false;
  return String(process.env.TEST_ACCOUNT_EMAILS || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(String(email).trim().toLowerCase());
};

const getStripe = ({ test = false } = {}) => {
  if (test) {
    if (!process.env.STRIPE_TEST_SECRET_KEY) {
      throw Object.assign(new Error('Test card payments are not configured.'), { status: 503 });
    }
    if (!testClient) testClient = new Stripe(process.env.STRIPE_TEST_SECRET_KEY);
    return testClient;
  }
  if (!isStripeConfigured()) {
    throw Object.assign(new Error('Card payments are not configured.'), { status: 503 });
  }
  if (!client) client = new Stripe(process.env.STRIPE_SECRET_KEY);
  return client;
};

// Stripe amounts are in the smallest currency unit (cents).
const toCents = (amount) => Math.round(Number(amount) * 100);

module.exports = { getStripe, isStripeConfigured, isTestAccount, toCents };
