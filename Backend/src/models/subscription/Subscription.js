const mongoose = require('mongoose');

const subscriptionSchema = new mongoose.Schema(
  {
    sub_id:{
      type:String,
      required:true,
      unique:true,
    },

    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    plan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      required: true,
    },

    // Computers covered; `amount` is the plan's price per computer times this.
    computers: {
      type: Number,
      default: 1,
    },

    amount: {
      type: Number,
      required: true,
    },

    status: {
      type: String,
      enum: ['active', 'paused', 'cancelled', 'expired'],
      default: 'active',
    },

    startDate: {
      type: Date,
      required: true,
    },

    nextRenewalDate: {
      type: Date,
      required: true,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    pausedAt: {
      type: Date,
      default: null,
    },
    
    // Gateway transaction that last extended this subscription, so applying
    // the same payment again (a retry after a failure) cannot add another month.
    lastTransactionId: {
      type: String,
      default: null,
    },

    renewalReminderSent: {
      type: Boolean,
      default: false
    },

    // Set when a paid plan ends (expired or cancelled period over): service
    // continues until this date, then the account drops to the Free plan.
    graceUntil: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Subscription', subscriptionSchema);