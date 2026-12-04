const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { startTestServer } = require('./helpers');
const gz = require('../src/utils/gravityZoneClient');
const bitdefender = require('../src/services/bitdefender.service');
const UserManagement = require('../src/models/user-management/User');
const AuthUser = require('../src/models/auth/User');
const AntivirusSchedule = require('../src/models/antivirus/AntivirusSchedule');
const DeviceAntivirus = require('../src/models/tools/deviceAntivirus');
const SelfHelpTool = require('../src/models/tools/SelfHelpTool');
const LogFile = require('../src/models/log-file/Logfile');
const JobLock = require('../src/models/system/JobLock');
const Payment = require('../src/models/subscription/Payment');
const Plan = require('../src/models/subscription/Plan');
const Subscription = require('../src/models/subscription/Subscription');
const PaymentClaim = require('../src/models/subscription/PaymentClaim');
const { runDueAntivirusScans } = require('../src/cron/antivirusScanScheduler');
const { activatePlan } = require('../src/utils/planActivation');
const { claim, complete } = require('../src/utils/paymentClaims');
const { runExclusive } = require('../src/utils/jobLock');
const { redactUrl } = require('../src/utils/logger');

const MINE = 'gz-A-TEST-WIN';
const THEIRS = 'gz-A-OTHER-WIN';

let t;
const scans = [];
before(async () => {
  t = await startTestServer();
  await UserManagement.updateOne({ _id: t.ids.user }, { $set: { rmm: { clientId: 12, siteId: t.TEST_SITE, siteName: 'Test Site' } } });
  bitdefender.triggerScan = async (endpointId) => { scans.push(endpointId); return ['task-9']; };
});
after(async () => { await t.close(); });

const login = async (email, password) => (await t.request('POST', '/auth/login', { body: { email, password } })).body.token;
const book = (endpointId, token = t.tokens.user) => t.request('POST', '/antivirus-schedules', {
  token, body: { serviceType: 'scan', preferredDate: '2020-01-01', preferredTime: '09:00', numberOfDevices: 1, endpointId },
});

// ── 1. Antivirus ownership ────────────────────────────────────────────────────

test('a customer can only book and run scans on their own endpoint', async () => {
  assert.equal((await book(THEIRS)).status, 404);
  assert.equal((await book('made-up-id')).status, 404);
  assert.equal((await book(MINE)).status, 201);

  assert.equal((await t.request('POST', '/self-help/bitdefender/scan-endpoint', { token: t.tokens.user, body: { endpointId: THEIRS } })).status, 404);
  assert.equal((await t.request('GET', `/self-help/scan-report?endpointId=${THEIRS}`, { token: t.tokens.user })).status, 404);

  const listed = await t.request('GET', '/self-help/bitdefender/company-endpoints', { token: t.tokens.user });
  assert.deepEqual(listed.body.endpoints.map((e) => e.id), [MINE]);
});

test('the scheduled-scan job re-checks ownership and runs each booking once', async () => {
  await AntivirusSchedule.deleteMany({});
  scans.length = 0;
  await book(MINE);
  // A booking stored before the checks existed, pointing at someone else's device.
  const legacy = await AntivirusSchedule.create({
    user: t.ids.user, serviceType: 'scan', preferredDate: new Date('2020-01-01'), preferredTime: '09:00',
    numberOfDevices: 1, endpointId: THEIRS,
  });

  await Promise.all([runDueAntivirusScans(), runDueAntivirusScans()]); // two instances at once
  assert.deepEqual(scans, [MINE]);
  assert.equal((await AntivirusSchedule.findById(legacy._id)).status, 'failed');

  await runDueAntivirusScans();
  assert.deepEqual(scans, [MINE]);
});

test('a typed hostname or a saved endpoint id is not proof of ownership', async () => {
  // The customer claims another customer's hostname.
  await t.request('POST', '/self-help/bitdefender/register-hostname', { token: t.tokens.user, body: { hostname: 'OTHER-PC' } });
  const status = await t.request('GET', '/self-help/bitdefender/status', { token: t.tokens.user });
  assert.equal(status.body.device.bitdefenderEndpointId, null);
  assert.notEqual(status.body.device.installStatus, 'installed');

  // A record that already points at someone else's endpoint cannot be used.
  await DeviceAntivirus.updateOne({ user: t.ids.user }, { $set: { bitdefenderEndpointId: THEIRS } });
  t.fake.calls.length = 0;
  assert.equal((await t.request('POST', '/self-help/bitdefender/scan', { token: t.tokens.user })).status, 400);
  assert.equal(t.fake.calls.filter((c) => c[0] === 'createScanTask').length, 0);

  // Their own hostname links normally.
  await t.request('POST', '/self-help/bitdefender/register-hostname', { token: t.tokens.user, body: { hostname: 'TEST-PC' } });
  const own = await t.request('GET', '/self-help/bitdefender/status', { token: t.tokens.user });
  assert.equal(own.body.device.bitdefenderEndpointId, MINE);
});

test('a hostname shared with another customer is never treated as owned', async () => {
  t.fake.agents.push({ agent_id: 'A-OTHER-DUP', hostname: 'test-pc', site: t.OTHER_SITE, site_name: 'Other Customer', plat: 'windows', status: 'online' });
  try {
    assert.equal((await book(MINE)).status, 404);
    const listed = await t.request('GET', '/self-help/bitdefender/company-endpoints', { token: t.tokens.user });
    assert.deepEqual(listed.body.endpoints, []);
  } finally {
    t.fake.agents.pop();
  }
});

test('scan records are private to their owner', async () => {
  const record = await SelfHelpTool.create({ user: t.ids.admin, category: 'security', status: 'completed', progress: 100, scanStartedAt: new Date() });
  assert.equal((await t.request('GET', `/self-help/status/${record._id}`, { token: t.tokens.user })).status, 404);
  const results = await t.request('GET', '/self-help/scan-results', { token: t.tokens.user });
  assert.equal(results.body.result.items.some((r) => String(r._id) === String(record._id)), false);
});

// ── 2. Sessions and administrator hierarchy ───────────────────────────────────

const makeUser = async (role, email) => {
  const user = await AuthUser.create({ name: email, email, password: 'Start@12345', role, isActive: true });
  return { id: String(user._id), token: await login(email, 'Start@12345') };
};

test('deactivation, role changes and logout end sessions immediately', async () => {
  const staff = await makeUser('admin', 'temp-admin@test.local');
  assert.equal((await t.request('GET', '/v1/users', { token: staff.token })).status, 200);

  // Demoted: the old token no longer works, and a new login is a customer.
  await t.request('PUT', `/v1/users/${staff.id}`, { token: t.tokens.superadmin, body: { role: 'user' } });
  assert.equal((await t.request('GET', '/v1/users', { token: staff.token })).status, 401);
  const asCustomer = await login('temp-admin@test.local', 'Start@12345');
  assert.equal((await t.request('GET', '/v1/users', { token: asCustomer })).status, 403);

  // Deactivated.
  await t.request('DELETE', `/v1/users/${staff.id}`, { token: t.tokens.superadmin });
  assert.equal((await t.request('GET', '/auth/me', { token: asCustomer })).status, 401);

  // Logout.
  const other = await makeUser('user', 'logout@test.local');
  assert.equal((await t.request('POST', '/auth/logout', { token: other.token })).status, 200);
  assert.equal((await t.request('GET', '/auth/me', { token: other.token })).status, 401);
});

test('password changes end other sessions; the person changing it stays signed in', async () => {
  const account = await makeUser('user', 'password@test.local');
  const second = await login('password@test.local', 'Start@12345');

  const changed = await t.request('PUT', `/v1/users/${account.id}`, {
    token: account.token, body: { password: 'Changed@12345', currentPassword: 'Start@12345' },
  });
  assert.equal(changed.status, 200);
  assert.equal((await t.request('GET', '/auth/me', { token: second })).status, 401);
  assert.equal((await t.request('GET', '/auth/me', { token: account.token })).status, 401);
  assert.equal((await t.request('GET', '/auth/me', { token: changed.body.token })).status, 200);

  // Reset by email link.
  const crypto = require('crypto');
  await AuthUser.updateOne({ _id: account.id }, { $set: {
    resetPasswordToken: crypto.createHash('sha256').update('reset-token').digest('hex'),
    resetPasswordExpiry: Date.now() + 60000,
  } });
  assert.equal((await t.request('POST', '/auth/reset-password', { body: { token: 'reset-token', password: 'Reset@12345' } })).status, 200);
  assert.equal((await t.request('GET', '/auth/me', { token: changed.body.token })).status, 401);
});

test('only the Super Admin can create, change, deactivate or delete a Super Admin', async () => {
  const admin = t.tokens.admin;
  const sa = t.ids.superadmin;
  assert.equal((await t.request('POST', '/v1/users', { token: admin, body: { name: 'x', email: 'sa2@test.local', password: 'Start@12345', role: 'superadmin' } })).status, 403);
  assert.equal((await t.request('PUT', `/v1/users/${sa}`, { token: admin, body: { role: 'user' } })).status, 403);
  assert.equal((await t.request('PUT', `/v1/users/${sa}`, { token: admin, body: { password: 'Hijack@12345' } })).status, 403);
  assert.equal((await t.request('DELETE', `/v1/users/${sa}`, { token: admin })).status, 403);
  assert.equal((await t.request('DELETE', `/v1/users/${sa}?action=delete`, { token: admin })).status, 403);
  assert.equal((await UserManagement.findById(sa).lean()).isActive, true);
  assert.equal((await t.request('GET', '/system-config/me', { token: t.tokens.superadmin })).status, 200);
});

// ── 3. Operational logs ───────────────────────────────────────────────────────

test('log listings are private and never expose the storage URL', async () => {
  await LogFile.create({ public_id: 'log-files/a.log', name: 'a.log', size: 10, secure_url: 'https://storage.example/secret', format: 'log' });
  const headers = { Authorization: `Bearer ${t.tokens.admin}` };
  for (const path of ['/data-management/files', '/system-logs', '/system-logs/stats']) {
    const res = await fetch(t.baseUrl + path, { headers });
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('cache-control'), /private/, path);
    assert.match(res.headers.get('cache-control'), /no-store/, path);
    assert.doesNotMatch(await res.text(), /storage\.example/, path);
  }
  const download = `/data-management/files/${encodeURIComponent('log-files/a.log')}/download`;
  assert.equal((await t.request('GET', download)).status, 401);
  assert.equal((await t.request('GET', download, { token: t.tokens.user })).status, 403);
});

test('device setup secrets are removed from request logs', () => {
  assert.equal(redactUrl('/api/device-identity/requests/abc?token=SECRET123'), '/api/device-identity/requests/abc?token=[redacted]');
  assert.equal(redactUrl('/api/device-identity/requests/abc/result?x=1&token=SECRET123&y=2'), '/api/device-identity/requests/abc/result?x=1&token=[redacted]&y=2');
  assert.equal(redactUrl('/api/device-identity/requests/callback/CODE42/result'), '/api/device-identity/requests/callback/[redacted]/result');
  assert.equal(redactUrl('/api/v1/users?page=2'), '/api/v1/users?page=2');
});

// ── Payments and jobs ─────────────────────────────────────────────────────────

test('applying the same payment twice adds one month and one invoice', async () => {
  const plan = await Plan.findOne({ name: 'home-starter' });
  const payment = { amount: 45, method: 'stripe', transactionId: 'pi_retry_1' };
  const first = await activatePlan({ userId: t.ids.user, plan, payment });
  const again = await activatePlan({ userId: t.ids.user, plan, payment });
  assert.equal(String(again.payment._id), String(first.payment._id));
  assert.equal(again.subscription.nextRenewalDate.getTime(), first.subscription.nextRenewalDate.getTime());
  assert.equal(await Payment.countDocuments({ transactionId: 'pi_retry_1' }), 1);

  // Failure between extending the subscription and recording the payment:
  // the retry records the payment without extending again.
  await Payment.deleteOne({ transactionId: 'pi_retry_1' });
  const resumed = await activatePlan({ userId: t.ids.user, plan, payment });
  assert.equal(resumed.payment.transactionId, 'pi_retry_1');
  assert.equal((await Subscription.findById(first.subscription._id)).nextRenewalDate.getTime(), first.subscription.nextRenewalDate.getTime());
});

test('an abandoned fulfilment can be resumed; a finished one cannot', async () => {
  const options = { recoverAfterMs: 60000 };
  assert.equal(await claim('stripe:pi_crash', null, options), true);
  assert.equal(await claim('stripe:pi_crash', null, options), false); // still in progress
  await PaymentClaim.collection.updateOne({ key: 'stripe:pi_crash' }, { $set: { updatedAt: new Date(Date.now() - 120000) } });
  assert.equal(await claim('stripe:pi_crash', null, options), true);  // server died: resumed once
  assert.equal(await claim('stripe:pi_crash', null, options), false);
  await complete('stripe:pi_crash');
  await PaymentClaim.collection.updateOne({ key: 'stripe:pi_crash' }, { $set: { updatedAt: new Date(Date.now() - 120000) } });
  assert.equal(await claim('stripe:pi_crash', null, options), false);

  // Claims without the option (refunds) are final.
  assert.equal(await claim('refund:1'), true);
  await PaymentClaim.collection.updateOne({ key: 'refund:1' }, { $set: { updatedAt: new Date(0) } });
  assert.equal(await claim('refund:1', null, options), false);
});

test('a job runs on one instance at a time and recovers after a crash', async () => {
  let running = 0, peak = 0, runs = 0;
  const task = async () => { running += 1; peak = Math.max(peak, running); runs += 1; await new Promise((r) => setTimeout(r, 50)); running -= 1; };
  const results = await Promise.all([1, 2, 3].map(() => runExclusive('test-job', 60000, task)));
  assert.equal(results.filter((r) => r.ran).length, 1);
  assert.equal(peak, 1);
  assert.equal((await runExclusive('test-job', 60000, task)).ran, true); // released after finishing

  await assert.rejects(runExclusive('test-job', 60000, async () => { throw new Error('boom'); }), /boom/);
  assert.equal((await JobLock.findOne({ name: 'test-job' })).lastError, 'boom');

  // A run that never released its lock (crash) is picked up once the lock expires.
  await JobLock.updateOne({ name: 'test-job' }, { $set: { owner: 'dead-instance', lockedUntil: new Date(Date.now() + 60000) } });
  assert.equal((await runExclusive('test-job', 60000, task)).ran, false);
  await JobLock.updateOne({ name: 'test-job' }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
  assert.equal((await runExclusive('test-job', 60000, task)).ran, true);
  assert.equal((await JobLock.findOne({ name: 'test-job' })).recoveries, 1);

  const jobs = await t.request('GET', '/health/jobs', { token: t.tokens.admin });
  assert.equal(jobs.body.jobs.some((j) => j.name === 'test-job'), true);
  assert.equal((await t.request('GET', '/health/jobs', { token: t.tokens.user })).status, 403);
  const health = await t.request('GET', '/health');
  assert.deepEqual([health.status, health.body.status], [200, 'ok']);
});

test('the device sync runs on one instance; the others adopt its result', async () => {
  const tacticalService = require('../src/services/tacticalRmm.service');
  const { syncRmmDevices, getSyncStatus } = require('../src/cron/rmmDeviceSync');
  const listSites = tacticalService.listSites;
  let syncs = 0;
  tacticalService.listSites = async (...args) => { syncs += 1; return listSites(...args); };
  try {
    // Another instance is syncing right now and finished its previous run a moment ago.
    const theirLastSuccess = new Date(Date.now() - 30000);
    await JobLock.updateOne(
      { name: 'rmm-device-sync' },
      { $set: { owner: 'other-instance', lockedUntil: new Date(Date.now() + 60000), lastSuccessAt: theirLastSuccess } },
      { upsert: true }
    );
    await syncRmmDevices({ force: true });
    assert.equal(syncs, 0);
    assert.equal(getSyncStatus().lastSuccessAt.getTime(), theirLastSuccess.getTime());
    assert.equal(getSyncStatus().stale, false);

    // Once that instance is done (or its lock has expired) this one syncs.
    await JobLock.updateOne({ name: 'rmm-device-sync' }, { $set: { lockedUntil: null } });
    await syncRmmDevices({ force: true });
    assert.equal(syncs, 1);
    assert.ok(getSyncStatus().lastSuccessAt > theirLastSuccess);
  } finally {
    tacticalService.listSites = listSites;
  }
});
