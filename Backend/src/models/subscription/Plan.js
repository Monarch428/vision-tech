const mongoose = require('mongoose');

// One document per plan tier. The catalogue itself lives in utils/plans.js and
// is written here at startup; `price` is per computer, per month.
const planSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      unique: true,
    },

    // Customer-facing name, e.g. "NVT Essentials Family".
    label: { type: String, default: null },

    // 'home' or 'business' for plans on sale; null for internal ones (the free
    // fallback and plans that are no longer sold).
    category: { type: String, enum: ['home', 'business', null], default: null },

    price: {
      type: Number,
      required: true,
    },

    // Number of computers this tier covers (maxComputers null = no upper limit).
    minComputers: { type: Number, default: 1 },
    maxComputers: { type: Number, default: 1 },

    // Priced individually by the NVT team; cannot be bought online.
    custom: { type: Boolean, default: false },

    billingCycle: {
      type: String,
      enum: ['monthly', 'yearly'],
      default: 'monthly',
    },

    features: [
      {
        type: String,
      },
    ],
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Plan', planSchema);
