const jwt = require('jsonwebtoken');
const SystemConfig = require('../models/system-config/SystemConfig');
const UserManagement = require('../models/user-management/User');

// Every token carries the account's `tokenVersion` (as `tv`). protect()
// compares it with the stored value on each request, so raising the stored
// value ends every session of that account at once: on logout, deactivation,
// a role change, or a password change/reset.

const signToken = async (userId) => {
  const [user, config] = await Promise.all([
    UserManagement.findById(userId).select('email role tokenVersion').lean(),
    SystemConfig.findOne().select('security.sessionTimeoutMinutes').lean(),
  ]);
  if (!user) throw new Error('User not found');
  const expiresIn = config?.security?.sessionTimeoutMinutes || 10;
  return jwt.sign(
    { id: user._id, email: user.email, role: user.role, tv: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: `${expiresIn}m` }
  );
};

const revokeSessions = (userId) => UserManagement.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });

module.exports = { signToken, revokeSessions };
