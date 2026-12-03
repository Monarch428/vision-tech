const crypto = require('crypto');
const os = require('os');
const JobLock = require('../models/system/JobLock');
const systemLogger = require('./systemLogger');

// Background jobs run on every server instance's clock. runExclusive() makes
// sure only one instance actually does the work for a given run, and that a
// run which died (crash, deploy, hang) is picked up again:
//   - the lock is a database record owned by this instance until `timeoutMs`;
//   - a finished run releases it and records success or the error;
//   - a run that never released it is "recovered": after the timeout the next
//     scheduled run takes the lock over and the recovery is counted and logged.
const INSTANCE_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;

let indexReady = null;
const ensureIndex = () => {
  if (!indexReady) indexReady = JobLock.createIndexes().catch((error) => { indexReady = null; throw error; });
  return indexReady;
};

const acquire = async (name, timeoutMs) => {
  await ensureIndex();
  const now = new Date();
  try {
    const previous = await JobLock.findOneAndUpdate(
      { name, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      { $set: { owner: INSTANCE_ID, lockedUntil: new Date(now.getTime() + timeoutMs), startedAt: now } },
      { upsert: true }
    );
    return { acquired: true, recovered: Boolean(previous?.lockedUntil) };
  } catch (error) {
    if (error.code === 11000) return { acquired: false }; // another instance holds it
    throw error;
  }
};

// Runs `task` unless another instance is already running job `name`.
// Returns { ran: false } when skipped, otherwise { ran: true, result }.
// Errors from the task are recorded and rethrown.
const runExclusive = async (name, timeoutMs, task) => {
  const { acquired, recovered } = await acquire(name, timeoutMs);
  if (!acquired) return { ran: false };

  if (recovered) {
    await JobLock.updateOne({ name }, { $inc: { recoveries: 1 }, $set: { lastRecoveredAt: new Date() } });
    await systemLogger({
      type: 'warning', action: 'JOB_RECOVERED', module: 'jobs',
      details: `Job "${name}" did not finish its previous run (crash, restart or timeout) and has been started again`,
    });
  }

  const startedAt = Date.now();
  const release = (fields) => JobLock.updateOne(
    { name, owner: INSTANCE_ID },
    { $set: { lockedUntil: null, lastDurationMs: Date.now() - startedAt, ...fields } }
  );
  try {
    const result = await task();
    await release({ lastSuccessAt: new Date(), lastError: null });
    return { ran: true, result };
  } catch (error) {
    await release({ lastError: String(error.message || error).slice(0, 500), lastErrorAt: new Date() });
    throw error;
  }
};

const jobState = (name) => JobLock.findOne({ name }).lean();

const jobStatus = () => JobLock.find().select('-_id -__v -owner').sort({ name: 1 }).lean();

module.exports = { runExclusive, jobState, jobStatus };
