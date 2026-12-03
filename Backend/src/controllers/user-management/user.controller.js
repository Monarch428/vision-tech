const bcrypt = require('bcryptjs');
const { isStaff } = require('../../middleware/auth.middleware');
const { getDeviceLimit } = require('../../utils/planLimits');
const User = require('../../models/user-management/User');
const SystemConfig = require('../../models/system-config/SystemConfig')
const Sub = require('../../models/subscription/Subscription');
const Plan = require('../../models/subscription/Plan');
const { formatLastLogin } = require('../../utils/timeFormatter');
const sendEmail = require('../../utils/sendEmail');
const systemLogger = require('../../utils/systemLogger');
const { provisionUserSite } = require('../../utils/rmmTenancy');
const { signToken, revokeSessions } = require('../../utils/sessions');

// Only the Super Admin may create, change, deactivate or delete a Super Admin.
const SUPER_ADMIN_ONLY = 'Only the Super Admin can manage a Super Admin account';

// The "new user" email to admins is a courtesy: if it can't be sent (e.g. SMTP
// not set up), log it and carry on rather than failing the account creation.
const emailAdminAboutNewUser = (message) =>
  sendEmail(message).catch((error) => systemLogger({
    type: 'warning', action: 'NEW_USER_EMAIL_FAILED', userEmail: message.to,
    details: `New-user notification not sent: ${error.message}`, module: 'email',
  }));

// Create User
const createUser = async (req, res) => {
  try {

    const { name, email, password, role, status, avatar } = req.body;

    const existingUser = await User.findOne({ email });

    if (role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({ success: false, message: SUPER_ADMIN_ONLY });
    }

    if (role === 'superadmin') {
      const existingSUpport = await User.findOne({ role: 'superadmin' });
      if (existingSUpport) {
        return res.status(400).json({
          success: false,
          message: 'Only one Super Admin is allowed',
        });
      }
    }

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'User already exists with this email',
      });
    }

    const config = await SystemConfig.findOne().lean();

    const minimumPasswordLength = config?.general?.minimumPasswordLength || 8;

    if (password.length < minimumPasswordLength) {
      return res.status(400).json({ message: `Password must be at least ${minimumPasswordLength} characters long` });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    //creating user
    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      role,
      isActive: status === 'inactive' ? false : true,
      avatar: avatar || '',
      plan: 'free',
    });

    //get freeplan

    const freePlan = await Plan.findOne({ name: /free/i });

    if (!freePlan) {
      throw new Error('Free plan not found. Please ensure a Free plan exists in the database.');
    }
    //Generate unique subscription ID

    const last_sub = await Sub.findOne({ sub_id: { $exists: true, $ne: null } }).sort({ createdAt: -1 });

    let nextSubId = 'SUB-001';
    if (last_sub && last_sub.sub_id) {
      const lastNumber = parseInt(last_sub.sub_id.split('-')[1], 10);
      nextSubId = `SUB-${String(lastNumber + 1).padStart(3, '0')}`;
    }

    //creating subscription for free plan
    const now = new Date();
    const nextRenewal = new Date();
    nextRenewal.setFullYear(nextRenewal.getFullYear() + 100); // free plan

    const subscription = await Sub.create({
      sub_id: nextSubId,
      user: user._id,
      plan: freePlan._id,
      amount: 0,
      status: 'active',
      startDate: now,
      nextRenewalDate: nextRenewal,
    });

    user.sub_id = subscription.sub_id;
    user.plan = freePlan.name;
    await user.save();

    const newUser = await User.findById(user._id).select('-password');

    if (config?.notifications?.newUserRegistration) {

      const adminUsers = await User.find({ role: 'admin' }).select('email name').lean();

      for (const admin of adminUsers) {
        await emailAdminAboutNewUser({
          to: admin.email,
          subject: `New User Registered — ${newUser.name}`,
          html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #16a34a;">New User Created</h2>
            <p>Hi <strong>${admin.name}</strong>,</p>
            <p>A new user has been added to the platform.</p>

            <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 16px 0;">
              <p style="margin: 4px 0;"><strong>Name:</strong> ${newUser.name}</p>
              <p style="margin: 4px 0;"><strong>Email:</strong> ${newUser.email}</p>
              <p style="margin: 4px 0;"><strong>Role:</strong> ${newUser.role}</p>
              <p style="margin: 4px 0;"><strong>Status:</strong> ${newUser.status}</p>
              <p style="margin: 4px 0;"><strong>Created At:</strong> ${new Date().toLocaleString()}</p>
            </div>

            <p style="color: #6b7280; font-size: 13px;">
              You can manage this user from the User Management section.
            </p>
            <p>Thanks,<br/><strong>NVT Essentials platform Support Team</strong></p>
          </div>
        `,
        });
      }

    }

    // Customer accounts get their own RMM device group straight away.
    await provisionUserSite(user._id);

    res.status(201).json({
      success: true,
      message: 'User created successfully',
      data: newUser,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error creating user',
      error: error.message,
    });
  }
};

// Get All Users
const getAllUsers = async (req, res) => {
  try {
    const users = await User.find()
      .select("-password")
      .sort({ createdAt: -1 })
      .lean();

    const now = new Date();

    const currentMonthUsers = users.filter((user) => {
      const createdAt = new Date(user.createdAt);

      return (
        createdAt.getMonth() === now.getMonth() &&
        createdAt.getFullYear() === now.getFullYear()
      );
    }).length;

    const userWithSubscription = await Promise.all(
      users.map(async (user) => {
        const subscription = await Sub.findOne({ user: user._id })
          .populate("plan", "name")
          .lean();

        return {
          _id: user._id,
          name: user.name,
          email: user.email,
          role: user.role,
          subscription: user.deletedAt
            ? "N/A"
            : subscription?.plan?.name || "Free",
          status: user.isActive ? "active" : "deactivated",
          isActive: user.isActive,
          lastLogin: user.lastLogin ?? null,
          lastLoginText: formatLastLogin(user.lastLogin),
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        };
      })
    );

    res.status(200).json({
      success: true,
      count: userWithSubscription.length,
      currentMonthCount: currentMonthUsers,
      data: userWithSubscription,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error fetching users",
      error: error.message,
    });
  }
};

// Get User By ID
const getUserById = async (req, res) => {
  try {
    if (!isStaff(req) && String(req.params.id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'You can only view your own profile' });
    }

    const user = await User.findById(req.params.id).select('-password');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.status(200).json({ success: true, data: user });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error fetching user',
      error: error.message,
    });
  }
};

// Update User
const updateUser = async (req, res) => {
  try {
    const staff = isStaff(req);
    const isSelf = String(req.params.id) === String(req.user.id);

    if (!staff && !isSelf) {
      return res.status(403).json({ success: false, message: 'You can only update your own profile' });
    }

    const {
      password,
      currentPassword,
      deviceName = req.body.deviceNames,
      serialNumber = req.body.serialNumbers,
    } = req.body;

    // Only staff may change role, plan, status, email or other account fields.
    const allowedFields = staff
      ? ['name', 'email', 'role', 'status', 'avatar', 'plan', 'isActive']
      : ['name', 'avatar'];
    const updateData = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) updateData[field] = req.body[field];
    }

    if (updateData.role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({ success: false, message: 'Only the Super Admin can assign the Super Admin role' });
    }

    // Get current user first
    const existingUser = await User.findById(req.params.id);

    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    if (existingUser.role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({ success: false, message: SUPER_ADMIN_ONLY });
    }

    if (password && isSelf) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, message: 'Current password is required' });
      }
      const withPassword = await User.findById(req.params.id).select('+password');
      const matches = await bcrypt.compare(currentPassword, withPassword.password || '');
      if (!matches) {
        return res.status(400).json({ success: false, message: 'Current password is incorrect' });
      }
    }

    // Check if trying to assign the Super Admin role to another user
    if (updateData.role === 'superadmin') {
      const existingSupport = await User.findOne({
        role: 'superadmin',
        _id: { $ne: req.params.id },
      });

      if (existingSupport) {
        return res.status(400).json({
          success: false,
          message: 'Only one Super Admin is allowed',
        });
      }
    }

    if (password) {
      updateData.password = await bcrypt.hash(password, 10);
    }

    // ------------------------------------
    // PLAN DEVICE LIMIT
    // ------------------------------------

    const plan = (existingUser.plan || 'free').toLowerCase();

    const deviceLimit = getDeviceLimit(plan);

    // ------------------------------------
    // DEVICE NAMES
    // ------------------------------------

    if (deviceName !== undefined) {
      const deviceNames = Array.isArray(deviceName)
        ? deviceName
            .map((name) => String(name).trim())
            .filter(Boolean)
        : deviceName
          ? [String(deviceName).trim()]
          : [];

      if (deviceNames.length > deviceLimit) {
        return res.status(400).json({
          success: false,
          message:
            plan === 'enterprise'
              ? 'Invalid device limit'
              : `${plan} plan allows maximum ${deviceLimit} device${
                  deviceLimit > 1 ? 's' : ''
                }.`,
        });
      }

      updateData.deviceNames = deviceNames;
    }

    // ------------------------------------
    // SERIAL NUMBERS
    // ------------------------------------

    if (serialNumber !== undefined) {
      const serialNumbers = Array.isArray(serialNumber)
        ? serialNumber
            .map((num) => String(num).trim())
            .filter(Boolean)
        : serialNumber
          ? [String(serialNumber).trim()]
          : [];

      if (serialNumbers.length > deviceLimit) {
        return res.status(400).json({
          success: false,
          message:
            plan === 'enterprise'
              ? 'Invalid device limit'
              : `${plan} plan allows maximum ${deviceLimit} device${
                  deviceLimit > 1 ? 's' : ''
                }.`,
        });
      }

      updateData.serialNumbers = serialNumbers;
    }

    // ------------------------------------
    // Device name + serial number count
    // should match
    // ------------------------------------

    const finalDeviceNames =
      updateData.deviceNames ?? existingUser.deviceNames ?? [];

    const finalSerialNumbers =
      updateData.serialNumbers ?? existingUser.serialNumbers ?? [];

    if (finalDeviceNames.length !== finalSerialNumbers.length) {
      return res.status(400).json({
        success: false,
        message:
          'Each device must have a corresponding serial number.',
      });
    }

    // ------------------------------------
    // UPDATE
    // ------------------------------------

    const user = await User.findByIdAndUpdate(
      req.params.id,
      updateData,
      {
        new: true,
        runValidators: true,
      }
    ).select('-password');

    // A new password, a different role or a deactivation ends the account's
    // existing sessions straight away. Someone changing their own password
    // gets a fresh token so only their other sessions are signed out.
    const roleChanged = updateData.role !== undefined && updateData.role !== existingUser.role;
    const deactivated = updateData.isActive === false && existingUser.isActive !== false;
    let token;
    if (password || roleChanged || deactivated) {
      await revokeSessions(user._id);
      if (isSelf && user.isActive !== false) token = await signToken(user._id);
    }

    res.status(200).json({
      success: true,
      message: 'User updated successfully',
      data: user,
      ...(token ? { token } : {}),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error updating user',
      error: error.message,
    });
  }
};

// Delete User
const deleteUser = async (req, res) => {
  try {
    const { action } = req.query;

    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    if (user.role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({ success: false, message: SUPER_ADMIN_ONLY });
    }

    //if actions -> permanant delete

    if (action === 'delete') {
      await Sub.deleteMany({ user: user._id });
      await User.findByIdAndDelete(user._id);

      return res.status(200).json({
        sucess: true,
        message: 'User and subscription deleted successfully',
      });
    }

    // If active → deactivate
    if (user.isActive) {
      user.deletedAt = new Date();
      user.isActive = false;
      user.tokenVersion = (user.tokenVersion || 0) + 1; // signs the account out now

      if (user.sub_id) {
        await Sub.findOneAndUpdate(
          { sub_id: user.sub_id },
          {
            status: 'paused',
            pausedAt: new Date(),
          }
        );
      }

      await user.save();

      return res.status(200).json({
        success: true,
        message: 'User deactivated successfully',
      });
    }

    // If inactive → activate
    user.deletedAt = null;
    user.isActive = true;

    if (user.sub_id) {
      await Sub.findOneAndUpdate(
        { sub_id: user.sub_id },
        {
          status: 'active',
          pausedAt: null,
        }
      );
    }

    await user.save();

    return res.status(200).json({
      success: true,
      message: 'User activated successfully',
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error updating user status',
      error: error.message,
    });
  }
};

const getUserSB = async (req, res) => {
  try {
    const users = await User.find()
      .select('name role')
      .lean();

    res.status(200).json({
      success: true,
      data: users,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

const getUserRole = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('role');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    res.status(200).json({
      success: true,
      data: { role: user.role },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error fetching user role',
      error: error.message,
    });
  }
};
// Remove a single serial number from the current user's record
// (used by the RMM page's "stop monitoring / remove device" action —
// this does NOT touch Tactical RMM itself, it just unlinks the serial
// number from this user so the device no longer matches their list).
const removeMySerialNumber = async (req, res) => {
  try {
    const { serialNumber } = req.params;

    if (!serialNumber) {
      return res.status(400).json({
        success: false,
        message: 'Serial number is required',
      });
    }

    const user = await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // Device names and serial numbers are paired by position; remove both.
    const index = (user.serialNumbers || []).findIndex(
      (s) => s.toLowerCase() === serialNumber.toLowerCase()
    );

    if (index === -1) {
      return res.status(404).json({
        success: false,
        message: 'That serial number is not registered to your account',
      });
    }

    user.serialNumbers.splice(index, 1);
    if (user.deviceNames?.length > index) user.deviceNames.splice(index, 1);
    await user.save();

    const updatedUser = await User.findById(user._id).select('-password');

    res.status(200).json({
      success: true,
      message: 'Serial number removed successfully',
      data: updatedUser,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error removing serial number',
      error: error.message,
    });
  }
};

module.exports = { createUser, getAllUsers, getUserById, updateUser, deleteUser, getUserSB, getUserRole,removeMySerialNumber };
