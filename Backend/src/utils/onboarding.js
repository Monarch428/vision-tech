const UserManagement = require('../models/user-management/User');
const RmmDevice = require('../models/rmm/RmmDevice');
const DeviceAntivirus = require('../models/tools/deviceAntivirus');
const FileBackup = require('../models/backup/FileBackup');
const FileBackupSchedule = require('../models/backup/FileBackupSchedule');
const SupportRequest = require('../models/support/SupportRequest');
const { isStaff } = require('../middleware/auth.middleware');
const { sendWelcome } = require('./paymentNotifications');
const { planLabel } = require('./plans');

// New customers sign up, pay, and only then reach anything technical:
//   register → payment → choose self-service or a technician → setup steps.
// Progress lives on the user (`onboarding`) so they can leave and come back.
// Accounts without `onboarding.required` (older and staff-created ones) are
// not part of this flow until they choose to start it from the dashboard.

const STEPS = ['agent', 'antivirus', 'backup'];

const isPaid = (user) => Boolean(user?.onboarding?.paidAt) || (user?.plan || 'free') !== 'free';

// What the installed software itself tells us, so steps tick without the
// customer having to say so (and when a technician did the work).
const detectSteps = async (userId) => {
  const [devices, antivirus, backup, schedule] = await Promise.all([
    RmmDevice.find({ user: userId, removedAt: null }).select('autoInstall createdAt').lean(),
    DeviceAntivirus.exists({ user: userId, installStatus: 'installed' }),
    FileBackup.exists({ user: userId, status: 'completed' }),
    FileBackupSchedule.exists({ user: userId, enabled: true }),
  ]);
  // How the automatic installs (utils/protectionAutoInstall.js) are going on
  // the customer's computers: 'installing', 'installed', 'failed' or null.
  const installs = Object.fromEntries(['antivirus', 'backup'].map((kind) => {
    const all = devices.map((device) => device.autoInstall?.[kind]?.status).filter(Boolean);
    return [kind, all.includes('installed') ? 'installed' : all.includes('failed') ? 'failed' : all.length ? 'installing' : null];
  }));
  // When the install that is still running began, for the "started … ago" on the setup page.
  const installStarted = Object.fromEntries(['antivirus', 'backup'].map((kind) => {
    const running = devices.filter((device) => ['pending', 'started'].includes(device.autoInstall?.[kind]?.status));
    const times = running.map((device) => new Date(device.autoInstall[kind].lastAttemptAt || device.createdAt).getTime());
    return [kind, installs[kind] === 'installing' && times.length ? new Date(Math.min(...times)) : null];
  }));
  return {
    installStarted,
    detected: {
      agent: devices.length > 0,
      antivirus: Boolean(antivirus) || installs.antivirus === 'installed',
      backup: Boolean(backup || schedule) || installs.backup === 'installed',
    },
    installs,
  };
};

const getOnboardingState = async (userId) => {
  const user = await UserManagement.findById(userId).select('plan onboarding').lean();
  const ob = user?.onboarding || {};
  const { detected, installs, installStarted } = await detectSteps(userId);
  const steps = Object.fromEntries(STEPS.map((step) => [step, Boolean(ob.steps?.[step]) || detected[step]]));
  // Accounts outside the flow still learn whether they have paid and set up a
  // computer, so the dashboard can offer them "Subscribe" / "Set up my computer".
  if (!ob.required) return { required: false, paid: isPaid(user), steps };

  // Setup walks through agent → antivirus → backup. Accounts that finished
  // under the earlier agent-only rule stay finished.
  const completed = Boolean(ob.completedAt) || STEPS.every((step) => steps[step]);
  if (completed && !ob.completedAt) {
    await UserManagement.updateOne({ _id: userId }, { $set: { 'onboarding.completedAt': new Date() } });
  }

  const ticket = ob.technician?.ticket
    ? await SupportRequest.findById(ob.technician.ticket).select('ticketNumber status').lean()
    : null;

  return {
    required: true,
    paid: isPaid(user),
    plan: user.plan,
    selectedPlan: ob.selectedPlan,
    selectedComputers: ob.selectedComputers || null,
    method: ob.method || null,
    steps,
    technician: ticket
      ? { ticketNumber: ticket.ticketNumber, status: ticket.status, preferredAt: ob.technician.preferredAt, phone: ob.technician.phone }
      : null,
    completed,
    installs,
    installStarted,
    // Required here, not at the top: that module needs isPaid from this one.
    autoInstall: require('./protectionAutoInstall').autoInstallsByPlatform(),
  };
};

// Called after a verified payment. The first one for a new customer records
// the moment and sends the welcome message (the receipt is sent separately).
const markOnboardingPaid = async (userId, plan) => {
  const { modifiedCount } = await UserManagement.updateOne(
    { _id: userId, 'onboarding.required': true, 'onboarding.paidAt': null },
    { $set: { 'onboarding.paidAt': new Date() } }
  );
  if (modifiedCount) sendWelcome(userId, planLabel(plan)); // best effort, not awaited
};

// Installers are only handed out once a new customer has paid.
const requirePaidOnboarding = async (req, res, next) => {
  try {
    if (isStaff(req)) return next();
    const user = await UserManagement.findById(req.user.id).select('plan onboarding').lean();
    if (user?.onboarding?.required && !isPaid(user)) {
      return res.status(402).json({
        success: false,
        code: 'PAYMENT_REQUIRED',
        message: 'Please complete your payment before downloading or installing software.',
      });
    }
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = { STEPS, isPaid, getOnboardingState, markOnboardingPaid, requirePaidOnboarding };
