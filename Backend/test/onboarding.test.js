const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const { startTestServer } = require('./helpers');
const { getStripe } = require('../src/utils/stripe');
const UserManagement = require('../src/models/user-management/User');
const SupportRequest = require('../src/models/support/SupportRequest');
const RmmDevice = require('../src/models/rmm/RmmDevice');

// Sign-up → payment → installation. Email and Stripe are faked (no network).
const sent = [];
nodemailer.createTransport = () => ({ sendMail: async (mail) => { sent.push(mail); } });

const stripe = getStripe();
const created = [];
const sessions = new Map();
stripe.checkout.sessions.create = async (params) => { created.push(params); return { id: 'cs_test_1', url: 'https://checkout.stripe.test/1' }; };
stripe.checkout.sessions.retrieve = async (id) => sessions.get(id);

const EMAIL = 'newcustomer@test.local';
let t;
let token;
let userId;
const api = (method, path, body) => t.request(method, path, { token, body });
const state = async () => (await api('GET', '/onboarding')).body.onboarding;

before(async () => {
  t = await startTestServer();
  await mongoose.connection.collection('systemconfigs').updateOne({}, {
    $set: { email: { smtpHost: 'smtp.test', smtpUsername: 'u', smtpPassword: 'p', fromEmail: 'noreply@test.local', fromName: 'Test' } },
  });
});
after(async () => { await t.close(); });

test('sign-up needs a paid plan but no device details', async () => {
  const base = { name: 'New Customer', email: EMAIL, password: 'Customer@123', source: 'usercreated' };
  assert.equal((await t.request('POST', '/auth/register', { body: base })).status, 400);
  assert.equal((await t.request('POST', '/auth/register', { body: { ...base, planName: 'free' } })).status, 400);

  const res = await t.request('POST', '/auth/register', { body: { ...base, planName: 'home-starter' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.requiresOtp, true);

  const user = await UserManagement.findOne({ email: EMAIL }).lean();
  assert.equal(user.onboarding.required, true);
  assert.equal(user.onboarding.selectedPlan, 'home-starter');
  assert.equal(user.plan, 'free');
  userId = String(user._id);
  await UserManagement.updateOne({ _id: userId }, { $set: { isActive: true } });
  token = jwt.sign({ id: userId, email: EMAIL, role: 'user' }, process.env.JWT_SECRET);
});

test('nothing can be downloaded or set up before payment', async () => {
  const before = await state();
  assert.equal(before.required, true);
  assert.equal(before.paid, false);

  const installer = await api('POST', '/devices/generate-installer', { plat: 'windows', arch: 'amd64' });
  assert.equal(installer.status, 402);
  assert.equal(installer.body.code, 'PAYMENT_REQUIRED');
  assert.equal((await api('GET', '/self-help/bitdefender/download-link')).status, 402);
  assert.equal((await api('PUT', '/onboarding/method', { method: 'self' })).status, 402);
  assert.equal((await api('POST', '/onboarding/technician', { preferredAt: new Date(Date.now() + 864e5), phone: '555' })).status, 402);
});

test('accounts outside the flow are unaffected', async () => {
  const res = await t.request('GET', '/onboarding', { token: t.tokens.user });
  assert.equal(res.body.onboarding.required, false);
  assert.equal(res.body.onboarding.paid, false);
  const installer = await t.request('POST', '/devices/generate-installer', { token: t.tokens.user, body: { plat: 'windows', arch: 'amd64' } });
  assert.notEqual(installer.status, 402);
});

test('payment returns to onboarding, unlocks setup and sends one welcome', async () => {
  await api('POST', '/payments/stripe/checkout', { planName: 'home-starter', returnTo: 'onboarding' });
  assert.match(created[0].success_url, /\/onboarding\?stripe_session=/);
  await api('POST', '/payments/stripe/checkout', { planName: 'home-starter', returnTo: 'https://evil.test' });
  assert.match(created[1].success_url, /\/user\/billingsubscriptions\?/);

  sessions.set('cs_onb', {
    id: 'cs_onb', status: 'complete', payment_status: 'paid', currency: 'usd', amount_total: 4500,
    payment_intent: 'pi_onb', client_reference_id: userId, metadata: { userId, planName: 'home-starter' },
  });
  sent.length = 0;
  assert.equal((await api('POST', '/payments/stripe/confirm', { sessionId: 'cs_onb' })).status, 200);
  assert.equal((await api('POST', '/payments/stripe/confirm', { sessionId: 'cs_onb' })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 200)); // emails are sent in the background

  const after = await state();
  assert.equal(after.paid, true);
  assert.equal(after.plan, 'home-starter');
  assert.equal(after.method, null);
  assert.equal(sent.filter((mail) => /Welcome to NVT Essentials/.test(mail.subject)).length, 1);
  assert.equal(sent.filter((mail) => /Payment receipt/.test(mail.subject)).length, 1);
  assert.notEqual((await api('POST', '/devices/generate-installer', { plat: 'windows', arch: 'amd64' })).status, 402);
});

test('self-service progress is saved, detected and completes', async () => {
  assert.equal((await api('PUT', '/onboarding/method', { method: 'someone-else' })).status, 400);
  assert.equal((await api('PUT', '/onboarding/method', { method: 'self' })).body.onboarding.method, 'self');
  assert.equal((await api('PUT', '/onboarding/steps/unknown', {})).status, 400);

  let current = (await api('PUT', '/onboarding/steps/antivirus', { done: true })).body.onboarding;
  assert.deepEqual(current.steps, { agent: false, antivirus: true, backup: false });
  current = (await api('PUT', '/onboarding/steps/antivirus', { done: false })).body.onboarding;
  assert.equal(current.steps.antivirus, false);
  assert.equal(current.completed, false);

  // An enrolled device ticks the agent step without the customer saying so.
  await RmmDevice.create({ agentId: 'A-NEW', siteId: 901, user: userId });
  assert.equal((await state()).steps.agent, true);

  // Setup then walks through antivirus and backup before it is finished.
  current = (await api('PUT', '/onboarding/steps/antivirus', { done: true })).body.onboarding;
  assert.deepEqual([current.completed, current.steps.antivirus, current.steps.backup], [false, true, false]);
  current = (await api('PUT', '/onboarding/steps/backup', { done: true })).body.onboarding;
  assert.equal(current.completed, true);
  assert.ok((await UserManagement.findById(userId).lean()).onboarding.completedAt);
});

test('a technician can be booked at any point and re-timed', async () => {
  const tomorrow = new Date(Date.now() + 864e5).toISOString();
  assert.equal((await api('POST', '/onboarding/technician', { preferredAt: new Date(Date.now() - 1000), phone: '555' })).status, 400);
  assert.equal((await api('POST', '/onboarding/technician', { preferredAt: tomorrow })).status, 400);

  const booked = (await api('POST', '/onboarding/technician', { preferredAt: tomorrow, phone: '555 0100', notes: '<b>Mac</b>' })).body.onboarding;
  assert.equal(booked.method, 'technician');
  assert.equal(booked.technician.status, 'open');
  assert.equal(new Date(booked.technician.preferredAt).toISOString(), tomorrow);
  assert.equal(booked.steps.agent, true); // earlier progress is kept

  const later = new Date(Date.now() + 2 * 864e5).toISOString();
  const moved = (await api('POST', '/onboarding/technician', { preferredAt: later, phone: '555 0100' })).body.onboarding;
  assert.equal(moved.technician.ticketNumber, booked.technician.ticketNumber);
  assert.equal(await SupportRequest.countDocuments({ user: userId }), 1);

  // Staff see it with every other ticket.
  const all = await t.request('GET', '/support-requests/all', { token: t.tokens.admin });
  assert.ok(all.body.data.some((ticket) => ticket.ticketNumber === booked.technician.ticketNumber));

  assert.equal((await api('PUT', '/onboarding/method', { method: 'self' })).body.onboarding.method, 'self');
});

test('an older account can start the flow from the dashboard; staff cannot', async () => {
  assert.equal((await t.request('POST', '/onboarding/start', { token: t.tokens.admin })).status, 403);
  const started = await t.request('POST', '/onboarding/start', { token: t.tokens.user });
  assert.equal(started.body.onboarding.required, true);
  assert.equal(started.body.onboarding.paid, false);
  const installer = await t.request('POST', '/devices/generate-installer', { token: t.tokens.user, body: { plat: 'windows', arch: 'amd64' } });
  assert.equal(installer.status, 402);
  assert.equal((await t.request('POST', '/devices/installer-file', { token: t.tokens.user, body: {} })).status, 402);
});
