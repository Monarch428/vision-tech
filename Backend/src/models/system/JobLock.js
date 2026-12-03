const mongoose = require('mongoose');

// One document per background job (utils/jobLock.js): who is running it now,
// until when that claim is valid, and how its last runs went.
const jobLockSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true },
    owner: { type: String, default: null },       // server instance holding the lock
    lockedUntil: { type: Date, default: null },   // null = not running
    startedAt: { type: Date, default: null },
    lastSuccessAt: { type: Date, default: null },
    lastDurationMs: { type: Number, default: null },
    lastError: { type: String, default: null },
    lastErrorAt: { type: Date, default: null },
    // Runs that ended without releasing the lock (crash, restart or timeout)
    // and were picked up again after it expired.
    recoveries: { type: Number, default: 0 },
    lastRecoveredAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('JobLock', jobLockSchema);
