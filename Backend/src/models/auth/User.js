const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
    },

    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, 'Please use a valid email'],
    },

    password: {
      type: String,
      required: [true, 'Password is required'],
      minlength: 6,
      select: false, // 🔥 hides password by default
    },

    role: {
      type: String,
      enum: ['admin', 'user', 'superadmin'], // superadmin = Super Admin (formerly "support")
      default: 'user',
    },

    isActive: {
      type: Boolean,
      default: true,
    },
    // Raised to end every session of this account (see utils/sessions.js).
    tokenVersion: {
      type: Number,
      default: 0,
    },

    // 🔥 separate from isActive: false until the signup OTP is confirmed.
    // Accounts created through the normal flow are verified immediately;
    // only the OTP-gated ('usercreated') signup path starts this as false.
    isVerified: {
      type: Boolean,
      default: true,
    },

    lastLogin: {
      type: Date,
      default: null,
    },

    resetPasswordToken: {
      type: String,
      default: null,
    },

    resetPasswordExpiry: {
      type: Date,
      default: null,
    },
    loginAttempts: {
      type: Number,
      default: 0,
      select: false,
    },
    lockUntil: {
      type: Date,
      select: false,
    },
    // Wrong guesses for the current emailed code; the code is voided after 5.
    otpAttempts: {
      type: Number,
      default: 0,
      select: false,
    },
    otpCode: {
      type: String,
      select: false,
    },
    otpExpiry: {
      type: Date,
      select: false,
    },

    // Tactical RMM agent_ids assigned to this user — used to filter the
    // /api/devices list so non-admin users only see their own device(s).
    rmmAgentIds: {
      type: [String],
      default: [],
    },

    deviceNames: {
  type: [String],
  default: [],
  required: [true, 'Device name is required'],
},

    serialNumbers: {
  type: [String],
  default: [],
  required: [true, 'Serial number is required'],
},

  },
  {
    timestamps: true,
  }
);

userSchema.index(
  { role: 1 },
  { unique: true, partialFilterExpression: { role: 'superadmin' } }
);

// ✅ Hash password before saving
userSchema.pre('save', async function () {
  if (!this.isModified('password')) return;

  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

// ✅ Compare password method
userSchema.methods.comparePassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('User', userSchema);