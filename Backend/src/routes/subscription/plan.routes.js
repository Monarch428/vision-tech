const express = require('express');
const Plan = require('../../models/subscription/Plan');

const router = express.Router();

// GET /api/plans — the plans on sale, so every page shows exactly what the
// server will charge. `price` is per computer, per month.
router.get('/', async (req, res) => {
  try {
    const plans = await Plan.find({ category: { $in: ['home', 'business'] } })
      .select('-_id name label category price minComputers maxComputers custom billingCycle features')
      .sort({ category: -1, minComputers: 1 })
      .lean();
    res.json({ success: true, plans });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
