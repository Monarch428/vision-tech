const express = require('express');
const { protect } = require('../../middleware/auth.middleware');
const { getOnboarding, startOnboarding, setMethod, setStep, retryInstall, requestTechnician } = require('../../controllers/onboarding/onboarding.controller');

const router = express.Router();

// A customer's own sign-up → payment → installation progress.
router.get('/', protect, getOnboarding);
router.post('/start', protect, startOnboarding);
router.put('/method', protect, setMethod);
router.put('/steps/:step', protect, setStep);
router.post('/installs/:kind/retry', protect, retryInstall);
router.post('/technician', protect, requestTechnician);

module.exports = router;
