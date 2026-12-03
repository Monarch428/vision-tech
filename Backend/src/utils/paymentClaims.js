const PaymentClaim = require('../models/subscription/PaymentClaim');

// Exactly-once guard for payment side effects (fulfilling a gateway payment,
// issuing a refund). The unique index makes the first claim win; others see
// `false` and must not repeat the side effect.
let indexReady = null;
const ensureIndex = () => {
  if (!indexReady) indexReady = PaymentClaim.createIndexes().catch((error) => { indexReady = null; throw error; });
  return indexReady;
};

// `recoverAfterMs` is for work that is safe to run again (plan activation):
// if the server died half-way, the claim is still "pending", and once it is
// that old the next attempt (webhook retry, customer returning) takes it over
// and finishes the job. Call complete() when the work is done. Without the
// option a claim is final, which is what refunds need.
const claim = async (key, user = null, { recoverAfterMs } = {}) => {
  await ensureIndex();
  try {
    await PaymentClaim.create({ key, user, ...(recoverAfterMs ? { state: 'pending' } : {}) });
    return true;
  } catch (error) {
    if (error.code !== 11000) throw error;
    if (!recoverAfterMs) return false;
    const abandoned = await PaymentClaim.findOneAndUpdate(
      { key, state: 'pending', updatedAt: { $lt: new Date(Date.now() - recoverAfterMs) } },
      { $set: { state: 'pending' } } // refreshes updatedAt, so only one retry takes it over
    );
    return Boolean(abandoned);
  }
};

const complete = (key) => PaymentClaim.updateOne({ key }, { $set: { state: 'done' } });

// Undo a claim when the side effect failed, so a retry can try again.
const release = (key) => PaymentClaim.deleteOne({ key });

// How long a fulfilment may sit unfinished before a retry may resume it.
const FULFILMENT_RECOVERY_MS = 5 * 60 * 1000;

module.exports = { claim, complete, release, FULFILMENT_RECOVERY_MS };
