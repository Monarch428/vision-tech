const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const User = require('../../models/auth/User');
const ManagementUser = require('../../models/user-management/User');
const Plan = require('../../models/subscription/Plan');
const { resolvePurchase } = require('../../utils/plans');
const systemConfig = require('../../models/system-config/SystemConfig');
const Subscription = require('../../models/subscription/Subscription');
const { createSessionLogger, destroySessionLogger, logger } = require("../../utils/logger");
const sendEmail = require('../../utils/sendEmail');
const systemLogger = require("../../utils/systemLogger");
const systemConfigModel = require('../../models/system-config/SystemConfig');
const { provisionUserSite } = require('../../utils/rmmTenancy');
const { signToken, revokeSessions } = require('../../utils/sessions');

const LOCK_DURATION_MS = 24 * 60 * 60 * 1000;

// The "new user" email to admins is a courtesy: if it can't be sent (e.g. SMTP
// not set up), log it and carry on rather than failing the account creation.
const emailAdminAboutNewUser = (message) =>
  sendEmail(message).catch((error) => systemLogger({
    type: 'warning', action: 'NEW_USER_EMAIL_FAILED', userEmail: message.to,
    details: `New-user notification not sent: ${error.message}`, module: 'email',
  }));

// ── Helpers ───────────────────────────────────────────────────────────────────

const generateToken = (user) => signToken(user._id);

const generateOtp = () => crypto.randomInt(100000, 999999).toString();

const hashResetToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

// Admin deactivation sets deletedAt. Self-signups also start with
// isActive:false (no deletedAt) until their code is verified, so isActive
// alone can't tell the two apart.
const getAccountState = async (userId) => {
  const doc = await ManagementUser.findById(userId).select('isActive deletedAt').lean();
  return {
    deactivated: doc?.isActive === false && Boolean(doc?.deletedAt),
    pendingActivation: doc?.isActive === false && !doc?.deletedAt,
  };
};

// Checks every login path must respect (password login and emailed-code login).
// Returns { status, message } to refuse, or null to allow.
const checkLoginPolicy = async (user, req) => {
  const config = await systemConfigModel.findOne().lean();

  if (config?.general?.maintenanceMode) {
    return { status: 503, message: 'The system is currently under maintenance. Please try again later.' };
  }

  const allowed = config?.security?.allowedIpAddresses || [];
  if (allowed.length > 0 && !allowed.includes('*') && !allowed.includes(req.ip)) {
    await systemLogger({
      type: 'warning', action: 'BLOCKED_IP_LOGIN_ATTEMPT', userEmail: user?.email || '',
      details: `Unauthorized IP ${req.ip} attempted to log in`, module: 'auth', ipAddress: req.ip,
    });
    return { status: 403, message: 'Access denied from this IP address' };
  }

  if (user) {
    if (user.lockUntil && user.lockUntil > Date.now()) {
      return { status: 403, message: 'Your account is locked due to too many failed attempts.' };
    }
    if ((await getAccountState(user._id)).deactivated) {
      return { status: 403, message: 'This account has been deactivated. Please contact support.' };
    }
  }
  return null;
};

// ── Controllers ───────────────────────────────────────────────────────────────

const refreshToken = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user || (await getAccountState(user._id)).deactivated) {
      return res.status(401).json({ message: "User not found or deactivated" });
    }

    const newToken = await generateToken(user);
    return res.status(200).json({ token: newToken });
  } catch (error) {
    return res.status(500).json({ message: "Token refresh failed", error: error.message });
  }
};

const register = async (req, res) => {
  let createdUserId = null;

  try {
    const { name, email, password, source, deviceName, serialNumber } = req.body;
    const isUserCreatedFlow = source === 'usercreated';

    // Device details are no longer asked for at sign-up: nothing technical
    // happens until the customer has paid (see utils/onboarding.js).
    if (!name || !email || !password) {
      return res.status(400).json({ message: 'Name, email and password are required' });
    }

    // The plan tier follows from Home/Business and the number of computers.
    let selected = null;
    if (isUserCreatedFlow) {
      try {
        selected = await resolvePurchase(req.body.planName, req.body.computers);
      } catch (error) {
        return res.status(400).json({ message: /quote/.test(error.message) ? error.message : 'Please choose a plan to sign up for.' });
      }
    }

    if (name.trim().length < 2) {
      return res.status(400).json({ message: 'Name must be at least 2 characters.' });
    }

    const emailNormalized = email.toLowerCase().trim();

    const existingUser = await ManagementUser.findOne({ email: emailNormalized });
    if (existingUser) {
      return res.status(400).json({ message: 'User already exists with this email' });
    }

    const config = await systemConfig.findOne().lean();
    const minimumPasswordLength = config?.general?.minimumPasswordLength || 8;

    if (password.length < minimumPasswordLength) {
      return res.status(400).json({
        message: `Password must be at least ${minimumPasswordLength} characters long`,
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const deviceNames = Array.isArray(deviceName)
  ? deviceName.map((name) => String(name).trim()).filter(Boolean)
  : deviceName
    ? [String(deviceName).trim()]
    : [];

    const serialNumbers = Array.isArray(serialNumber)
  ? serialNumber.map((number) => String(number).trim()).filter(Boolean)
  : serialNumber
    ? [String(serialNumber).trim()]
    : [];

    const user = await ManagementUser.create({
      name: name.trim(),
      email: emailNormalized,
      password: hashedPassword,
      role: 'user',
      // pending accounts stay inactive until the OTP is verified
      isActive: isUserCreatedFlow ? false : true,
      avatar: '',
      plan: 'free',
      deviceNames,
      serialNumbers,
      ...(isUserCreatedFlow
        ? { onboarding: { required: true, selectedPlan: selected.plan.name, selectedComputers: selected.computers } }
        : {}),
    });

    // Track this so we can roll it back manually if anything below fails —
    // there's no DB transaction here, so a failed subscription creation
    // must not leave an orphaned user record behind.
    createdUserId = user._id;

    // ── Assign free plan, same pattern as admin createUser ──────────────────
    const freePlan = await Plan.findOne({ name: /free/i });

    if (!freePlan) {
      throw new Error('Free plan not found. Please ensure a Free plan exists in the database.');
    }

    // Only trust sub_id values that actually match the expected SUB-### format.
    // A malformed/legacy value here (or a previous NaN bug) must not poison
    // every future signup with a duplicate key error.
    const lastSub = await Subscription.findOne({ sub_id: { $regex: /^SUB-\d+$/ } })
      .sort({ createdAt: -1 });

    let nextSubId = 'SUB-001';
    if (lastSub && lastSub.sub_id) {
      const lastNumber = parseInt(lastSub.sub_id.split('-')[1], 10);
      nextSubId = `SUB-${String(lastNumber + 1).padStart(3, '0')}`;
    }

    const now = new Date();
    const nextRenewal = new Date(now);
    nextRenewal.setFullYear(nextRenewal.getFullYear() + 100);

    await Subscription.create({
      sub_id: nextSubId,
      user: user._id,
      plan: freePlan._id,
      amount: 0,
      status: 'active',
      startDate: now,
      nextRenewalDate: nextRenewal,
    });

    user.sub_id = nextSubId;
    user.plan = freePlan.name;
    await user.save();

    // ── Notify admins, same as admin createUser ─────────────────────────────
    if (config?.notifications?.newUserRegistration) {
      const adminUsers = await ManagementUser.find({ role: 'admin' }).select('email name').lean();

      for (const admin of adminUsers) {
        await emailAdminAboutNewUser({
          to: admin.email,
          subject: `New User Registered — ${user.name}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <h2 style="color: #16a34a;">New User Registered</h2>
              <p>Hi <strong>${admin.name}</strong>,</p>
              <p>A new user has signed up on the platform.</p>
              <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 16px 0;">
                <p style="margin: 4px 0;"><strong>Name:</strong> ${user.name}</p>
                <p style="margin: 4px 0;"><strong>Email:</strong> ${user.email}</p>
                <p style="margin: 4px 0;"><strong>Role:</strong> ${user.role}</p>
                <p style="margin: 4px 0;"><strong>Registered At:</strong> ${new Date().toLocaleString()}</p>
              </div>
              <p style="color: #6b7280; font-size: 13px;">
                You can manage this user from the User Management section.
              </p>
              <p>Thanks,<br/><strong>NVT Essentials Support Team</strong></p>
            </div>
          `,
        });
      }
    }

    // ── usercreated flow: hold off on the token, send an OTP instead ────────
    if (isUserCreatedFlow) {
      // Fetch through the auth User model — same collection, but this is the
      // schema that carries otpCode / otpExpiry (see login/verifyOtp above).
      const authUser = await User.findById(user._id).select('+otpCode +otpExpiry');

      const otp = generateOtp();
      const salt = await bcrypt.genSalt(10);
      authUser.otpCode = await bcrypt.hash(otp, salt);
      authUser.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
      authUser.otpAttempts = 0;
      await authUser.save();

      let emailed = true;
      try {
        await sendEmail({
          to: authUser.email,
          subject: 'Verify your NVT Essentials account',
          html: `
            <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:24px">
              <h2 style="color:#1a1a1a">Verify your account</h2>
              <p style="color:#555">Use this code to activate your account. It expires in <strong>10 minutes</strong>.</p>
              <div style="font-size:32px;font-weight:700;letter-spacing:8px;color:#22c55e;margin:24px 0">
                ${otp}
              </div>
              <p style="color:#aaa;font-size:12px;">If you didn't create this account, you can ignore this email.</p>
            </div>
          `,
        });
      } catch (emailError) {
        // Live: the customer can't continue without the code, so say what went wrong.
        if (process.env.NODE_ENV === 'production') {
          throw Object.assign(new Error('We could not send your verification email. Please try again in a few minutes.'), { status: 503, cause: emailError });
        }
        // Development without SMTP set up: print the code so sign-up can still be tested.
        logger.warn(`Verification email not sent (${emailError.message}). Code for ${authUser.email}: ${otp}`);
        emailed = false;
      }

      await systemLogger({
        type: emailed ? 'success' : 'warning', action: emailed ? 'USER_REGISTER_OTP_SENT' : 'USER_REGISTER_OTP_NOT_SENT', user: user._id,
        userEmail: user.email,
        details: emailed ? 'OTP sent to verify newly created account' : 'Verification email not sent: SMTP is not configured (System Config > Email). The code is in the server log.',
        module: 'auth', ipAddress: req.ip,
      });

      return res.status(201).json({
        message: 'Account created. Verification code sent to your email.',
        requiresOtp: true,
        email: user.email,
      });
    }

    // ── normal public self-registration: issue token right away ─────────────
    // The account is active now, so it gets its own RMM device group.
    await provisionUserSite(user._id);
    const token = await generateToken(user);

    res.status(201).json({
      message: 'User registered successfully',
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role },
    });
  } catch (error) {
    // Roll back the user record if it was created but something after it
    // failed (e.g. subscription creation) — otherwise every failure here
    // leaves a permanent orphaned account with sub_id: null, isActive: false.
    if (createdUserId) {
      try {
        await ManagementUser.findByIdAndDelete(createdUserId);
      } catch (cleanupError) {
        console.error('Failed to roll back orphaned user after register error:', cleanupError);
      }
    }

    res.status(error.status || 500).json({ message: error.status ? error.message : 'Register failed', error: error.message });
  }
};

const login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password)
      return res.status(400).json({ message: "Email and password are required" });

    const config = await systemConfigModel.findOne();

    const underMaintenance = config?.general?.maintenanceMode || false;
    if (underMaintenance) {
      return res.status(503).json({
        message: "The system is currently under maintenance. Please try again later.",
      });
    }

    const allowedIpAddresses = config?.security?.allowedIpAddresses || [];
    const ipRestrictionEnabled =
      allowedIpAddresses.length > 0 && !allowedIpAddresses.includes("*");

    if (ipRestrictionEnabled && !allowedIpAddresses.includes(req.ip)) {
      await systemLogger({
        type: "warning",
        action: "BLOCKED_IP_LOGIN_ATTEMPT",
        details: `Unauthorized IP ${req.ip} attempted to log in with email ${email}`,
        module: "auth",
        ipAddress: req.ip,
      });
      return res.status(403).json({ message: "Access denied from this IP address" });
    }

    const emailNormalized = email.toLowerCase().trim();
    const user = await User.findOne({ email: emailNormalized })
      .select("+password +loginAttempts +lockUntil");

    if (!user) {
      await systemLogger({
        type: "warning", action: "USER_LOGIN_FAILED", userEmail: emailNormalized,
        details: "Login failed: user not found", module: "auth", ipAddress: req.ip,
      });
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const maxAttempts = config?.security?.maxLoginAttempts;
    if (!maxAttempts) {
      return res.status(500).json({ message: "Login policy not configured. Contact administrator." });
    }

    const now = Date.now();

    // Account still locked
    if (user.lockUntil && user.lockUntil > now) {
      return res.status(403).json({
        message: "Your account has been locked for 24 hours due to too many failed attempts.",
        locked: true,
        lockUntil: user.lockUntil,
      });
    }

    // Lock expired — reset
    if (user.lockUntil && user.lockUntil <= now) {
      user.loginAttempts = 0;
      user.lockUntil = undefined;
    }

    const isMatch = await user.comparePassword(password);

    if (!isMatch) {
      user.loginAttempts = (user.loginAttempts || 0) + 1;

      if (user.loginAttempts >= maxAttempts) {
        user.lockUntil = new Date(now + LOCK_DURATION_MS);
        await user.save();

        await systemLogger({
          type: "warning", action: "USER_ACCOUNT_LOCKED", user: user._id,
          userEmail: user.email,
          details: `Account locked for 24h after ${maxAttempts} failed attempts`,
          module: "auth", ipAddress: req.ip,
        });

        return res.status(403).json({
          message: `Too many failed attempts. Your account is locked for 24 hours.`,
          locked: true,
          lockUntil: user.lockUntil,
        });
      }

      await user.save();

      await systemLogger({
        type: "warning", action: "USER_LOGIN_FAILED", user: user._id,
        userEmail: user.email, details: "Login failed: invalid password",
        module: "auth", ipAddress: req.ip,
      });

      return res.status(400).json({
        message: "Invalid credentials",
        attemptsLeft: maxAttempts - user.loginAttempts,
      });
    }

    // ── Credentials valid ──────────────────────────────────────────────────
    if ((await getAccountState(user._id)).deactivated) {
      return res.status(403).json({ message: 'This account has been deactivated. Please contact support.' });
    }

    user.loginAttempts = 0;
    user.lockUntil = undefined;
    user.lastLogin = new Date();

    const twoFactorEnabled = config?.security?.requireTwoFactorAuth ?? true;

    if (!twoFactorEnabled) {
      await user.save();
      const token = await generateToken(user);

      await systemLogger({
        type: 'success', action: 'USER_LOGIN', user: user._id,
        userEmail: user.email, details: 'Login complete (2FA disabled)',
        module: 'auth', ipAddress: req.ip,
        metadata: { role: user.role, userAgent: req.headers['user-agent'] },
      });

      return res.status(200).json({
        message: 'Login successful.',
        requiresOtp: false,
        token,
        user: { id: user._id, name: user.name, email: user.email, role: user.role },
      });
    }

    // ── 2FA enabled — issue OTP ────────────────────────────────────────────
    const otp = generateOtp();
    const salt = await bcrypt.genSalt(10);
    user.otpCode = await bcrypt.hash(otp, salt);
    user.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
    user.otpAttempts = 0;
    await user.save();

    await sendEmail({
      to: user.email,
      subject: 'Your NVT Essentials login verification code',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:24px">
          <h2 style="color:#1a1a1a">Verify your login</h2>
          <p style="color:#555">Use this code to complete sign-in. It expires in <strong>10 minutes</strong>.</p>
          <div style="font-size:32px;font-weight:700;letter-spacing:8px;color:#22c55e;margin:24px 0">
            ${otp}
          </div>
          <p style="color:#aaa;font-size:12px;">If you didn't attempt to log in, secure your account immediately.</p>
        </div>
      `,
    });

    await systemLogger({
      type: 'success', action: 'USER_OTP_SENT', user: user._id,
      userEmail: user.email, details: 'OTP sent for 2FA',
      module: 'auth', ipAddress: req.ip,
    });

    return res.status(200).json({
      message: 'Verification code sent to your email.',
      requiresOtp: true,
      email: user.email,
      user: { name: user.name },
    });

  } catch (error) {
    await systemLogger({
      type: "error", action: "USER_LOGIN_ERROR",
      userEmail: req.body?.email || "", details: error.message,
      module: "auth", ipAddress: req.ip,
    });
    return res.status(500).json({ message: "Login failed", error: error.message });
  }
};

const verifyOtp = async (req, res) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp)
      return res.status(400).json({ message: 'Email and OTP are required.' });

    const emailNormalized = email.toLowerCase().trim();
    const user = await User.findOne({ email: emailNormalized })
      .select('+otpCode +otpExpiry +otpAttempts +lockUntil');

    if (!user || !user.otpCode || !user.otpExpiry) {
      return res.status(400).json({ message: 'No pending verification found.' });
    }

    const refusal = await checkLoginPolicy(user, req);
    if (refusal) return res.status(refusal.status).json({ message: refusal.message });

    // OTP expired
    if (user.otpExpiry < new Date()) {
      user.otpCode = undefined;
      user.otpExpiry = undefined;
      await user.save();
      return res.status(400).json({ message: 'OTP has expired. Please log in again.' });
    }

    const isValid = await bcrypt.compare(String(otp), user.otpCode);
    if (!isValid) {
      user.otpAttempts = (user.otpAttempts || 0) + 1;
      if (user.otpAttempts >= MAX_OTP_ATTEMPTS) {
        user.otpCode = undefined;
        user.otpExpiry = undefined;
        user.otpAttempts = 0;
        await user.save();
        return res.status(429).json({ message: 'Too many incorrect codes. Please request a new code.' });
      }
      await user.save();
      return res.status(400).json({ message: 'Invalid OTP.' });
    }

    // Clear OTP and issue token
    user.otpCode = undefined;
    user.otpExpiry = undefined;
    user.otpAttempts = 0;
    user.lastLogin = new Date();
    await user.save();

    // A self-signup becomes active once its emailed code is confirmed.
    if ((await getAccountState(user._id)).pendingActivation) {
      await ManagementUser.updateOne({ _id: user._id }, { $set: { isActive: true, isVerified: true } });
      await provisionUserSite(user._id);
    }

    const token = await generateToken(user);

    await systemLogger({
      type: 'success', action: 'USER_LOGIN', user: user._id,
      userEmail: user.email, details: '2FA verified — login complete',
      module: 'auth', ipAddress: req.ip,
      metadata: { role: user.role, userAgent: req.headers['user-agent'] },
    });

    return res.status(200).json({
      message: 'Login successful.',
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role },
    });

  } catch (error) {
    await systemLogger({
      type: 'error', action: 'USER_OTP_ERROR',
      userEmail: req.body?.email || '', details: error.message,
      module: 'auth', ipAddress: req.ip,
    });
    return res.status(500).json({ message: 'OTP verification failed.', error: error.message });
  }
};

const loginTimer = async (req, res) => {
  try {
    const { email } = req.body;

    const config = await systemConfigModel.findOne();
    const maxAttempts = config?.security?.maxLoginAttempts;

    if (!maxAttempts) {
      return res.status(500).json({ message: "Login policy not configured." });
    }

    if (!email) {
      return res.status(200).json({ locked: false, attemptsLeft: maxAttempts });
    }

    const emailNormalized = email.toLowerCase().trim();
    const user = await User.findOne({ email: emailNormalized })
      .select("+loginAttempts +lockUntil");

    if (!user) {
      return res.status(200).json({ locked: false, attemptsLeft: maxAttempts });
    }

    const now = Date.now();

    if (user.lockUntil && user.lockUntil > now) {
      return res.status(200).json({
        locked: true,
        lockUntil: user.lockUntil,
        attemptsLeft: 0,
      });
    }

    return res.status(200).json({
      locked: false,
      attemptsLeft: maxAttempts - (user.loginAttempts || 0),
    });

  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    res.status(200).json({ user });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch user', error: error.message });
  }
};

const forgotPassword = async (req, res) => {
  const { email } = req.body;
  try {
    if (!email) {
      return res.status(400).json({ message: 'Email is required.' });
    }
    const emailNormalized = String(email).toLowerCase().trim();
    const user = await User.findOne({ email: emailNormalized });

    if (!user) {
      return res.status(200).json({ message: 'If this email exists, a reset link has been sent.' });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetExpiry = Date.now() + 60 * 60 * 1000;

    // Only a hash is stored, so a leaked database or backup can't be used to reset passwords.
    user.resetPasswordToken = hashResetToken(resetToken);
    user.resetPasswordExpiry = resetExpiry;
    await user.save();

    // FRONTEND_URL in production; locally fall back to the (CORS-allowlisted) origin of the request.
    const appUrl = (process.env.FRONTEND_URL || req.get('origin') || '').replace(/\/$/, '');
    const resetLink = `${appUrl}/reset-password?token=${resetToken}`;

    await sendEmail({
      to: emailNormalized,
      subject: 'Reset your NVT Essentials password',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:24px">
          <h2 style="color:#1a1a1a">Reset your password</h2>
          <p style="color:#555">Click the button below. This link expires in <strong>1 hour</strong>.</p>
          <a href="${resetLink}" style="display:inline-block;margin:16px 0;padding:12px 28px;
            background:#22c55e;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">
            Reset Password
          </a>
          <p style="color:#aaa;font-size:12px;">If you didn't request this, ignore this email.</p>
        </div>
      `,
    });

    res.status(200).json({ message: 'If this email exists, a reset link has been sent.' });
  } catch (error) {
    res.status(500).json({ message: 'Something went wrong.', error: error.message });
  }
};

const resetPassword = async (req, res) => {
  const { token, password } = req.body;
  try {
    if (!token || !password) {
      return res.status(400).json({ message: 'Token and new password are required.' });
    }

    const config = await systemConfigModel.findOne().lean();
    const minLength = config?.security?.minimumPasswordLength || 8;
    if (String(password).length < minLength) {
      return res.status(400).json({ message: `Password must be at least ${minLength} characters long.` });
    }

    const user = await User.findOne({
      resetPasswordToken: hashResetToken(token),
      resetPasswordExpiry: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired reset link.' });
    }

    // Plain value: the model's pre-save hook hashes it (hashing here too made reset passwords unusable).
    user.password = password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpiry = undefined;
    user.loginAttempts = 0;
    user.lockUntil = undefined;
    await user.save();
    // Anyone still signed in with the old password is signed out.
    await revokeSessions(user._id);

    await systemLogger({
      type: 'success', action: 'USER_PASSWORD_RESET', user: user._id,
      userEmail: user.email, details: 'Password reset via email link',
      module: 'auth', ipAddress: req.ip,
    });

    res.status(200).json({ message: 'Password reset successful.' });
  } catch (error) {
    res.status(500).json({ message: 'Something went wrong.', error: error.message });
  }
};

const logout = async (req, res) => {
  try {
    // Ends the session on the server too, so a copied token stops working.
    await revokeSessions(req.user.id);
    logger.info(`User ${req.user?.email} logged out`);
    res.status(200).json({ message: "Logged out successfully" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const resendOtp = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email)
      return res.status(400).json({ message: 'Email is required.' });

    const emailNormalized = email.toLowerCase().trim();
    const user = await User.findOne({ email: emailNormalized })
      .select('+otpCode +otpExpiry +otpAttempts +lockUntil');

    // Also used by "Forgot password?" to sign in with an emailed code, so it
    // applies the same policy as password login. Unknown emails get the same
    // reply as real ones, so the response doesn't reveal which accounts exist.
    const generic = { message: 'If this account exists, a code has been sent to its email.' };

    const refusal = await checkLoginPolicy(user, req);
    if (refusal) return res.status(refusal.status).json({ message: refusal.message });
    if (!user) return res.status(200).json(generic);

    const lastIssuedAt = user.otpExpiry ? user.otpExpiry.getTime() - OTP_TTL_MS : 0;
    if (Date.now() - lastIssuedAt < OTP_RESEND_COOLDOWN_MS) {
      return res.status(429).json({ message: 'Please wait a minute before requesting another code.' });
    }

    // Generate new OTP
    const otp = generateOtp();
    const salt = await bcrypt.genSalt(10);
    user.otpCode = await bcrypt.hash(otp, salt);
    user.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
    user.otpAttempts = 0;
    await user.save();

    await sendEmail({
      to: user.email,
      subject: 'Your new NVT Essentials login verification code',
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:24px">
          <h2 style="color:#1a1a1a">New verification code</h2>
          <p style="color:#555">Your previous code was replaced. This one expires in <strong>10 minutes</strong>.</p>
          <div style="font-size:32px;font-weight:700;letter-spacing:8px;color:#22c55e;margin:24px 0">
            ${otp}
          </div>
          <p style="color:#aaa;font-size:12px;">If you didn't request this, secure your account immediately.</p>
        </div>
      `,
    });

    await systemLogger({
      type: 'success', action: 'USER_OTP_RESENT', user: user._id,
      userEmail: user.email, details: 'OTP resent for 2FA',
      module: 'auth', ipAddress: req.ip,
    });

    return res.status(200).json({ message: 'A new code has been sent to your email.' });

  } catch (error) {
    await systemLogger({
      type: 'error', action: 'USER_OTP_RESEND_ERROR',
      userEmail: req.body?.email || '', details: error.message,
      module: 'auth', ipAddress: req.ip,
    });
    return res.status(500).json({ message: 'Failed to resend OTP.', error: error.message });
  }
};

module.exports = {
  register,
  login,
  verifyOtp,
  loginTimer,
  getMe,
  forgotPassword,
  resetPassword,
  logout,
  resendOtp,
  refreshToken,
};
