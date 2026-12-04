const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: true,
    },
    role: {
      type: String,
      enum: ['admin', 'user', 'superadmin'], // superadmin = Super Admin (formerly "support")
      default: 'user',
      required: true,
    },
    status: {
      type: String,
      enum: ['active', 'inactive', 'suspended'],
      default: 'active',
    },
    avatar: {
      type: String,
      default: '',
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    lastActiveAt: {
      type: Date,
      default: Date.now,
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
    plan: {
      type: String,
      default: 'free',
    },
    // Computers the current plan covers (the account's device limit).
    computers: {
      type: Number,
      default: 1,
    },
    sub_id: {
      type: String,
      default: null,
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
    // The Tactical RMM Site that holds this customer's devices. Device
    // ownership is decided by this link, not by typed serial numbers.
    rmm: {
      clientId: { type: Number, default: null },
      siteId: { type: Number, default: null },
      siteName: { type: String, default: null },
      linkedAt: { type: Date, default: null },
    },
    // Sign-up → payment → installation progress (utils/onboarding.js). Only
    // self-sign-ups have required:true; older and staff-created accounts skip it.
    onboarding: {
      required: { type: Boolean, default: false },
      selectedPlan: { type: String, default: null },
      selectedComputers: { type: Number, default: null },
      paidAt: { type: Date, default: null },
      method: { type: String, enum: ['self', 'technician', null], default: null },
      // When the customer ticked a step themselves; steps are also detected automatically.
      steps: {
        agent: { type: Date, default: null },
        antivirus: { type: Date, default: null },
        backup: { type: Date, default: null },
      },
      technician: {
        ticket: { type: mongoose.Schema.Types.ObjectId, ref: 'SupportRequest', default: null },
        preferredAt: { type: Date, default: null },
        phone: { type: String, default: null },
      },
      completedAt: { type: Date, default: null },
    },
  },
  {
    timestamps: true,
    collection: 'users',
  }
);

module.exports = mongoose.model('User-Management', userSchema);