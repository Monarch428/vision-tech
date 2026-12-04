const { LEGACY_DEVICE_LIMITS } = require('./plans');

// Computers an account may have monitored: the number it pays for. `user` needs
// `plan` and `computers`. Single source of truth for the backend.
const getDeviceLimit = (user) => {
  const plan = String(user?.plan || 'free').toLowerCase();
  if (plan === 'free') return 1;
  return LEGACY_DEVICE_LIMITS[plan] ?? Math.max(1, Number(user?.computers) || 1);
};

const describeLimit = (user) => {
  const limit = getDeviceLimit(user);
  return limit === Infinity ? 'unlimited devices' : `${limit} device${limit === 1 ? '' : 's'}`;
};

// Cloud storage for customers' file backups, in bytes, per account.
const MB = 1024 * 1024;
const BACKUP_LIMITS = {
  free: 500 * MB,
  home: 5 * 1024 * MB,
  business: 50 * 1024 * MB,
};
const LEGACY_BACKUP_LIMITS = { pro: BACKUP_LIMITS.home, enterprise: BACKUP_LIMITS.business };

const getBackupLimit = (planName) => {
  const plan = String(planName || 'free').toLowerCase();
  return LEGACY_BACKUP_LIMITS[plan] ?? BACKUP_LIMITS[plan.split('-')[0]] ?? BACKUP_LIMITS.free;
};

module.exports = { getDeviceLimit, describeLimit, BACKUP_LIMITS, getBackupLimit };
