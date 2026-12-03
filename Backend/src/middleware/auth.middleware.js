const jwt = require('jsonwebtoken');
const UserManagement = require('../models/user-management/User');

// "superadmin" (shown as Super Admin) was previously called "support".
const SUPER_ADMIN = 'superadmin';
const STAFF_ROLES = ['admin', SUPER_ADMIN];

// The token proves who is asking; the account record decides what they may do
// now. Role, active state and session version are read on every request, so a
// deactivation, role change, password reset or logout takes effect immediately
// instead of when the token expires.
const protect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        message: 'Not authorized, token missing',
      });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const account = await UserManagement.findById(decoded.id).select('role isActive tokenVersion').lean();
    if (!account || account.isActive === false || (decoded.tv || 0) !== (account.tokenVersion || 0)) {
      return res.status(401).json({
        message: 'Not authorized, session ended',
      });
    }

    // Tokens carry `id`; many controllers read `_id`, so expose both.
    // Accounts stored before the role rename may still say "support".
    req.user = { ...decoded, _id: decoded.id, role: account.role === 'support' ? SUPER_ADMIN : account.role };
    next();
  } catch (error) {
    return res.status(401).json({
      message: 'Not authorized, invalid token',
    });
  }
};

// Use after protect(): allows the request only when the account's current role is listed.
const authorize = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({
      message: 'Forbidden: insufficient permissions',
    });
  }
  next();
};

const isStaff = (req) => STAFF_ROLES.includes(req.user?.role);

module.exports = {
  protect,
  authorize,
  isStaff,
  STAFF_ROLES,
  SUPER_ADMIN,
};
