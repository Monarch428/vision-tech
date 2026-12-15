const UserManagement = require('../../models/user-management/User');
const SupportRequest = require('../../models/support/SupportRequest');
const { STEPS, isPaid, getOnboardingState } = require('../../utils/onboarding');
const { isStaff } = require('../../middleware/auth.middleware');
const { emailUser } = require('../../utils/paymentNotifications');
const notifyStaff = require('../../utils/notifyStaff');
const systemLogger = require('../../utils/systemLogger');
const { syncRmmDevices } = require('../../cron/rmmDeviceSync');
const { retryProtectionInstall, INSTALLS } = require('../../utils/protectionAutoInstall');

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fail = (res, status, message) => res.status(status).json({ success: false, message });

// Loads the caller for a change to their onboarding; replies and returns null
// when they are not in the flow or have not paid yet.
const loadPaidCustomer = async (req, res) => {
  const user = await UserManagement.findById(req.user.id).select('name email plan onboarding');
  if (!user?.onboarding?.required) { fail(res, 404, 'There is no setup in progress for this account.'); return null; }
  if (!isPaid(user)) { fail(res, 402, 'Please complete your payment first.'); return null; }
  return user;
};

const sendState = async (req, res) => res.json({ success: true, onboarding: await getOnboardingState(req.user.id) });

// The setup page asks every few seconds while the customer installs the agent.
// The regular device sync runs every 2 minutes; while someone is waiting it is
// brought forward (at most once per WAITING_SYNC_MS, for everyone together) so
// the page moves on soon after the computer connects.
const WAITING_SYNC_MS = 20 * 1000;
let lastWaitingSync = 0;

// GET /api/onboarding[?waiting=1]
const getOnboarding = async (req, res) => {
  try {
    const onboarding = await getOnboardingState(req.user.id);
    if (req.query.waiting && onboarding.required && onboarding.paid && !onboarding.completed && Date.now() - lastWaitingSync > WAITING_SYNC_MS) {
      lastWaitingSync = Date.now();
      syncRmmDevices({ force: true }).catch(() => {}); // in the background; the next request sees the result
    }
    res.json({ success: true, onboarding });
  } catch (error) {
    fail(res, 500, error.message);
  }
};

// POST /api/onboarding/start
// Lets a customer who signed up before this flow existed (or dismissed the old
// setup prompt) enter it from the dashboard. Nothing changes for accounts already in it.
const startOnboarding = async (req, res) => {
  try {
    if (isStaff(req)) return fail(res, 403, 'Setup is for customer accounts.');
    await UserManagement.updateOne({ _id: req.user.id }, { $set: { 'onboarding.required': true } });
    await sendState(req, res);
  } catch (error) {
    fail(res, 500, error.message);
  }
};

// PUT /api/onboarding/method { method: 'self' | 'technician' }
const setMethod = async (req, res) => {
  try {
    const { method } = req.body;
    if (!['self', 'technician'].includes(method)) return fail(res, 400, 'Choose self-service or technician-assisted installation.');
    const user = await loadPaidCustomer(req, res);
    if (!user) return;
    user.onboarding.method = method;
    await user.save();
    await sendState(req, res);
  } catch (error) {
    fail(res, 500, error.message);
  }
};

// POST /api/onboarding/installs/:kind/retry
// "Install it now" after the automatic antivirus or backup install failed.
const retryInstall = async (req, res) => {
  try {
    const { kind } = req.params;
    if (!Object.hasOwn(INSTALLS, kind)) return fail(res, 400, 'Unknown install.');
    if (!(await loadPaidCustomer(req, res))) return;
    if (!(await retryProtectionInstall(req.user.id, kind))) return fail(res, 409, 'There is no failed install to try again.');
    syncRmmDevices({ force: true }).catch(() => {}); // starts it now, in the background
    await sendState(req, res);
  } catch (error) {
    fail(res, 500, error.message);
  }
};

// PUT /api/onboarding/steps/:step { done: boolean }
const setStep = async (req, res) => {
  try {
    const { step } = req.params;
    if (!STEPS.includes(step)) return fail(res, 400, 'Unknown setup step.');
    const user = await loadPaidCustomer(req, res);
    if (!user) return;
    user.onboarding.steps[step] = req.body.done === false ? null : new Date();
    await user.save();
    await sendState(req, res);
  } catch (error) {
    fail(res, 500, error.message);
  }
};

const nextTicketNumber = async () => {
  const last = await SupportRequest.findOne({ ticketNumber: { $exists: true, $ne: null } }).sort({ createdAt: -1 });
  const match = last?.ticketNumber?.match(/\d+$/);
  return `REQ-${(match ? parseInt(match[0], 10) : 0) + 1}`;
};

// POST /api/onboarding/technician { preferredAt, phone, notes }
// Books (or re-times) a technician-assisted installation. It is a support
// ticket, so staff see and assign it in Support Requests like any other.
const requestTechnician = async (req, res) => {
  try {
    const preferredAt = new Date(req.body.preferredAt);
    const phone = String(req.body.phone || '').trim().slice(0, 40);
    const notes = String(req.body.notes || '').trim().slice(0, 1000);
    if (Number.isNaN(preferredAt.getTime()) || preferredAt <= new Date()) {
      return fail(res, 400, 'Choose a date and time in the future for your appointment.');
    }
    if (!phone) return fail(res, 400, 'Please give us a phone number the technician can reach you on.');

    const user = await loadPaidCustomer(req, res);
    if (!user) return;

    const when = preferredAt.toUTCString();
    const description = [
      `Technician-assisted installation requested for ${when}.`,
      `Phone: ${phone}`,
      'To do: install and configure the NVT management agent, the antivirus, and the backup (including a backup strategy for this customer).',
      notes && `Customer notes: ${notes}`,
    ].filter(Boolean).join('\n');

    let ticket = user.onboarding.technician?.ticket
      ? await SupportRequest.findOne({ _id: user.onboarding.technician.ticket, status: { $in: ['open', 'in-progress'] } })
      : null;
    const rescheduled = Boolean(ticket);
    if (ticket) {
      ticket.description = description;
      ticket.activity.push({ message: `Customer changed the requested time to ${when}`, by: user.name, status: ticket.status });
      await ticket.save();
    } else {
      ticket = await SupportRequest.create({
        user: user._id,
        createdBy: user._id,
        ticketNumber: await nextTicketNumber(),
        subject: 'Technician-assisted installation (NVT Essentials setup)',
        description,
        priority: 'medium',
        category: 'technical',
        duration: 60,
      });
    }

    user.onboarding.method = 'technician';
    user.onboarding.technician = { ticket: ticket._id, preferredAt, phone };
    await user.save();

    await systemLogger({
      type: 'success', action: 'ONBOARDING_TECHNICIAN_REQUESTED', user: user._id, userEmail: user.email,
      details: `${ticket.ticketNumber}: technician-assisted installation ${rescheduled ? 're-timed to' : 'requested for'} ${when}`,
      module: 'onboarding', ipAddress: req.ip,
    });

    // Emails are best effort and must not hold up or fail the booking.
    notifyStaff({
      subject: `Technician installation ${rescheduled ? 're-timed' : 'requested'}: ${ticket.ticketNumber}`,
      html: `<p><strong>${escapeHtml(user.name)}</strong> (${escapeHtml(user.email)}) asked for a technician-assisted installation.</p>
        <p><strong>Preferred time:</strong> ${when}<br/><strong>Phone:</strong> ${escapeHtml(phone)}</p>
        ${notes ? `<p><strong>Notes:</strong> ${escapeHtml(notes)}</p>` : ''}
        <p>Ticket ${ticket.ticketNumber} is in Support Requests. Please confirm the appointment with the customer.</p>`,
    }).catch(() => undefined);
    emailUser(user._id, `We received your technician appointment request (${ticket.ticketNumber})`, (u) => `
      <p>Hi ${escapeHtml(u.name || '')},</p>
      <p>Thanks for booking a technician-assisted installation. You asked for <strong>${when}</strong>.</p>
      <p>An NVT technician will contact you on ${escapeHtml(phone)} to confirm the time. They will install and set up
      your management agent, antivirus and backup with you, so there is nothing you need to prepare.</p>
      <p>Your reference is <strong>${ticket.ticketNumber}</strong>.</p>
      <p>Thanks,<br/><strong>NVT Essentials Support Team</strong></p>`).catch(() => undefined);

    await sendState(req, res);
  } catch (error) {
    fail(res, 500, error.message);
  }
};

module.exports = { getOnboarding, startOnboarding, setMethod, setStep, retryInstall, requestTechnician };
