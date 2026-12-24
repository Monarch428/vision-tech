const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { startTestServer } = require('./helpers');
const { syncRmmDevices, enforceDeviceLimit } = require('../src/cron/rmmDeviceSync');
const { evaluateDeviceAlerts } = require('../src/utils/rmmAlerts');
const { runSubscriptionLifecycle } = require('../src/cron/subscriptionLifecycle');
const RmmDevice = require('../src/models/rmm/RmmDevice');
const RmmAlert = require('../src/models/rmm/RmmAlert');
const RmmAction = require('../src/models/rmm/RmmAction');
const Subscription = require('../src/models/subscription/Subscription');
const Plan = require('../src/models/subscription/Plan');
const UserManagement = require('../src/models/user-management/User');
const { activatePlan } = require('../src/utils/planActivation');

let t;
const link = (siteId) => t.request('PUT', '/devices/sites/link', { token: t.tokens.admin, body: { userId: t.ids.user, siteId } });
const unlink = () => t.request('DELETE', `/devices/sites/link/${t.ids.user}`, { token: t.tokens.admin });

before(async () => {
  t = await startTestServer();
  await syncRmmDevices({ force: true });
});
after(async () => { await t.close(); });
beforeEach(async () => {
  t.fake.calls.length = 0;
  await RmmAction.deleteMany({});
  await unlink();
  // Linking, unlinking and removals start a background sync; wait for it so it
  // can't change the records a test is working with.
  await syncRmmDevices();
});

test('unlinked customers see no devices and receive a temporary setup error', async () => {
  const list = await t.request('GET', '/devices', { token: t.tokens.user });
  assert.equal(list.body.linked, false);
  assert.equal(list.body.devices.length, 0);
  const installer = await t.request('POST', '/devices/generate-installer', { token: t.tokens.user, body: {} });
  assert.equal(installer.status, 503);
  assert.equal(installer.body.message, 'Automatic RMM setup is temporarily unavailable. Please try again shortly.');
});

test('linking scopes devices to the customer Site; one Site per account', async () => {
  assert.equal((await t.request('PUT', '/devices/sites/link', { token: t.tokens.user, body: { userId: t.ids.user, siteId: t.TEST_SITE } })).status, 403);
  assert.equal((await link(t.TEST_SITE)).status, 200);
  const list = await t.request('GET', '/devices', { token: t.tokens.user });
  assert.deepEqual(list.body.devices.map((d) => d.hostname), ['TEST-PC']);
  const second = await t.request('PUT', '/devices/sites/link', { token: t.tokens.admin, body: { userId: t.ids.superadmin, siteId: t.TEST_SITE } });
  assert.equal(second.status, 409);
  assert.equal((await t.request('GET', '/devices/A-OTHER-WIN', { token: t.tokens.user })).status, 404);
});

test('installers always use the customer Site, even if the browser sends another', async () => {
  await UserManagement.updateOne({ _id: t.ids.user }, { $set: { plan: 'home-family', computers: 5 } });
  await link(t.TEST_SITE);
  const res = await t.request('POST', '/devices/generate-installer', { token: t.tokens.user, body: { siteId: t.OTHER_SITE, clientId: 1 } });
  assert.equal(res.status, 200);
  assert.deepEqual(t.fake.calls, [['generateInstaller', t.TEST_SITE]]);
  await UserManagement.updateOne({ _id: t.ids.user }, { $set: { plan: 'free' } });
});

test('the Windows download is one file that installs and enrols in the customer Site', async () => {
  const download = async (body = {}) => {
    const res = await fetch(`${t.baseUrl}/devices/installer-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t.tokens.user}` },
      body: JSON.stringify({ siteId: t.OTHER_SITE, ...body }),
    });
    return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), file: Buffer.from(await res.arrayBuffer()) };
  };
  await UserManagement.updateOne({ _id: t.ids.user }, { $set: { plan: 'home-family', computers: 5 } });
  await link(t.TEST_SITE);

  const exe = await download();
  assert.equal(exe.status, 200);
  assert.match(exe.name, /NVT-Essentials-Agent-Setup\.exe/);
  assert.equal(exe.file.subarray(0, 2).toString(), 'MZ');
  assert.deepEqual(t.fake.calls, [['generateInstallerFile', t.TEST_SITE]]);

  // If Tactical cannot build the .exe, a script that downloads and enrols is sent instead.
  t.fake.exeUnavailable = true;
  const bat = await download();
  t.fake.exeUnavailable = false;
  assert.equal(bat.status, 200);
  assert.match(bat.name, /NVT-Essentials-Agent-Setup\.bat/);
  const script = bat.file.toString();
  assert.match(script, new RegExp(`-m install --client-id \\d+ --site-id ${t.TEST_SITE} --auth TOKEN`));
  assert.ok(script.includes('cd /d "%TEMP%"'));
  assert.ok(script.includes('sig=a%%2Fb'), 'percent signs in the address are doubled for a script file');

  // macOS: a script for "sudo bash" that picks the Mac's own processor type.
  const mac = await download({ plat: 'darwin', arch: 'amd64' });
  assert.equal(mac.status, 200);
  assert.match(mac.name, /NVT-Essentials-Agent-Setup\.sh/);
  const macScript = mac.file.toString();
  assert.ok(macScript.startsWith('#!/bin/bash\n'));
  assert.ok(macScript.includes('arch=${ARCH}&plat=darwin"'));
  assert.match(macScript, new RegExp(`\\n"\\$WORK/tacticalagent" -m install --client-id \\d+ --site-id ${t.TEST_SITE} --auth TOKEN\\n`));

  // Linux: Tactical's own script, made to work from a desktop terminal too.
  t.fake.calls.length = 0;
  const linux = await download({ plat: 'linux' });
  assert.equal(linux.status, 200);
  assert.match(linux.name, /NVT-Essentials-Agent-Setup\.sh/);
  assert.ok(linux.file.toString().startsWith('#!/usr/bin/env bash\nunset DISPLAY\nif [[ $DISPLAY ]]'));
  assert.deepEqual(t.fake.calls, [['generateLinuxInstallScript', t.TEST_SITE]]);
  assert.equal((await download({ plat: 'solaris' })).status, 400);

  // The same limits as the command: plan size, and payment.
  await UserManagement.updateOne({ _id: t.ids.user }, { $set: { plan: 'free' } });
  const full = await download();
  assert.equal(full.status, 409);
  assert.equal(JSON.parse(full.file.toString()).code, 'DEVICE_LIMIT_REACHED');
});

test('customers at their plan limit cannot create installers', async () => {
  await link(t.TEST_SITE); // Free plan: 1 device, Test Site already has 1
  const res = await t.request('POST', '/devices/generate-installer', { token: t.tokens.user, body: {} });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'DEVICE_LIMIT_REACHED');
});

test('the write safety lock blocks changes on Sites outside the allow-list', async () => {
  assert.equal((await t.request('POST', '/devices/generate-installer', { token: t.tokens.admin, body: { siteId: t.OTHER_SITE } })).status, 403);
  assert.equal((await t.request('DELETE', '/devices/A-OTHER-WIN', { token: t.tokens.admin })).status, 403);
  assert.equal((await t.request('POST', '/devices/A-OTHER-WIN/actions/restart', { token: t.tokens.admin, body: { confirm: true } })).status, 403);
  assert.deepEqual(t.fake.calls, []);
});

test('customers can only act on their own devices', async () => {
  await link(t.TEST_SITE);
  assert.equal((await t.request('DELETE', '/devices/A-OTHER-WIN', { token: t.tokens.user })).status, 404);
  assert.equal((await t.request('POST', '/devices/A-OTHER-WIN/actions/restart', { token: t.tokens.user, body: { confirm: true } })).status, 404);
  assert.deepEqual(t.fake.calls, []);
});

test('remote actions: confirmation, script, cooldown and audit', async () => {
  await link(t.TEST_SITE);
  const path = '/devices/A-TEST-WIN/actions/restart';
  assert.equal((await t.request('POST', path, { token: t.tokens.user, body: {} })).status, 400);
  assert.equal((await t.request('POST', path, { token: t.tokens.user, body: { confirm: true } })).status, 200);
  assert.deepEqual(t.fake.calls, [['runScript', 'A-TEST-WIN', 81, ['-Wait 60']]]);
  assert.equal((await t.request('POST', path, { token: t.tokens.user, body: { confirm: true } })).status, 429);
  assert.equal(await RmmAction.countDocuments({ agentId: 'A-TEST-WIN', status: 'sent' }), 1);
  assert.equal((await t.request('POST', '/devices/A-TEST-WIN/actions/format-disk', { token: t.tokens.user, body: { confirm: true } })).status, 400);
});

test('device details never expose software uninstall commands', async () => {
  await link(t.TEST_SITE);
  const res = await t.request('GET', '/devices/A-TEST-WIN/details', { token: t.tokens.user });
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(res.body.software).includes('uninstall'), false);
  assert.equal(res.body.remoteDesktopUrl, null); // staff only
  const staff = await t.request('GET', '/devices/A-TEST-WIN/details', { token: t.tokens.admin });
  assert.match(staff.body.remoteDesktopUrl, /\/takecontrol\/A-TEST-WIN$/);
});

test('removing a device uninstalls it (allowed Site, owner)', async () => {
  await link(t.TEST_SITE);
  assert.equal((await t.request('DELETE', '/devices/A-TEST-WIN', { token: t.tokens.user })).status, 200);
  assert.deepEqual(t.fake.calls, [['uninstallAgent', 'A-TEST-WIN']]);
});

test('devices beyond the plan limit are flagged, newest first', async () => {
  const day = 86400000;
  await RmmDevice.insertMany([0, 1, 2].map((i) => ({
    agentId: `FAKE-${i}`, siteId: t.TEST_SITE, user: t.ids.user, hostname: `fake-${i}`, firstSeenAt: new Date(Date.now() - (3 - i) * day),
  })));
  const user = await UserManagement.findById(t.ids.user).lean();
  await enforceDeviceLimit({ ...user, plan: 'free' });
  const flags = await RmmDevice.find({ agentId: /^FAKE-/ }).sort({ firstSeenAt: 1 }).lean();
  assert.deepEqual(flags.map((d) => d.overLimit), [false, true, true]);
  await RmmDevice.deleteMany({ agentId: /^FAKE-/ });
});

test('antivirus and backup are installed automatically on a new customer computer, and only there', async () => {
  const DeviceAntivirus = require('../src/models/tools/deviceAntivirus');
  process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID = '95';
  process.env.RMM_SCRIPT_BACKUP_INSTALL_ID = '96';
  const newPc = (id, extra = {}) => ({ agent_id: id, hostname: id, site: t.TEST_SITE, site_name: 'Test Site', plat: 'windows', status: 'online', ...extra });
  // Linking starts a background sync; let it finish so each sync here sees the agents just added.
  const sync = async () => { await syncRmmDevices(); await syncRmmDevices({ force: true }); };
  const installs = () => t.fake.calls.filter((c) => c[0] === 'runScript' && [95, 96, 97].includes(c[2])).map((c) => `${c[1]}:${c[2]}`);
  const customer = (set) => UserManagement.updateOne({ _id: t.ids.user }, { $set: { plan: 'business-office', computers: 20, ...set } });
  const state = async (agentId) => (await RmmDevice.findOne({ agentId }).lean()).autoInstall;
  try {
    await link(t.TEST_SITE);

    // An account that did not come through sign-up and payment is left alone.
    await customer({});
    t.fake.agents.push(newPc('AV-OLD-ACCOUNT'));
    await sync();
    assert.deepEqual(installs(), []);

    // A paying customer: the computer that enrols now gets both, once.
    await customer({ 'onboarding.required': true, 'onboarding.paidAt': new Date() });
    t.fake.agents.push(newPc('AV-NEW'), newPc('AV-OFFLINE', { status: 'offline' }), newPc('AV-MAC', { plat: 'darwin' }));
    await sync();
    assert.deepEqual(installs(), ['AV-NEW:95', 'AV-NEW:96']);
    // The script runs with the variables saved on it in Tactical.
    assert.deepEqual(t.fake.calls.find((c) => c[0] === 'runScript' && c[2] === 95)[4], ['KEY_95={{global.KEY}}']);
    assert.deepEqual([(await state('AV-NEW')).antivirus.status, (await state('AV-NEW')).backup.status], ['started', 'started']);
    const record = await DeviceAntivirus.findOne({ user: t.ids.user }).lean();
    assert.deepEqual([record.installStatus, record.hostname], ['installing', 'AV-NEW']);
    // Computers that were already there (TEST-PC, AV-OLD-ACCOUNT) are never touched,
    // nor is a Mac while no Mac script is configured.
    for (const untouched of ['A-TEST-WIN', 'AV-OLD-ACCOUNT', 'AV-MAC']) {
      assert.equal((await state(untouched))?.antivirus?.status ?? null, null, untouched);
    }

    await sync();
    assert.equal(installs().length, 2, 'not repeated on later syncs');

    // The offline computer gets them when it comes online.
    t.fake.agents.find((a) => a.agent_id === 'AV-OFFLINE').status = 'online';
    await sync();
    assert.deepEqual(installs().slice(2), ['AV-OFFLINE:95', 'AV-OFFLINE:96']);

    // macOS and Linux have their own scripts.
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID_MAC = '97';
    t.fake.agents.push(newPc('AV-MAC-2', { plat: 'darwin' }), newPc('AV-LINUX', { plat: 'linux' }));
    await sync();
    assert.deepEqual(installs().slice(4), ['AV-MAC-2:97']);
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID_MAC = '';

    // Only the scripts that are configured are run; with none, nothing is queued.
    process.env.RMM_SCRIPT_BACKUP_INSTALL_ID = '';
    t.fake.agents.push(newPc('AV-ONLY'));
    await sync();
    assert.deepEqual(installs().slice(5), ['AV-ONLY:95']);
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID = '';
    t.fake.agents.push(newPc('AV-DISABLED'));
    await sync();
    assert.equal(installs().length, 6);

    // "policy": Tactical's own policy installs it, so the portal runs nothing
    // but still tells the customer and follows the antivirus.
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID = 'policy';
    await DeviceAntivirus.deleteMany({ user: t.ids.user });
    t.fake.agents.push(newPc('AV-POLICY'));
    await sync();
    assert.equal(installs().length, 6);
    assert.equal((await state('AV-POLICY')).antivirus.status, 'started');
    assert.equal((await DeviceAntivirus.findOne({ user: t.ids.user }).lean()).hostname, 'AV-POLICY');
    const shown = (await t.request('GET', '/onboarding', { token: t.tokens.user })).body.onboarding.autoInstall;
    assert.deepEqual(shown.windows, ['antivirus']);

    // "policy:<script id>": the result of the policy's own task is read back.
    // No result yet = still installing; 0 or 1061 (already there) = installed.
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID = 'policy:168';
    process.env.RMM_SCRIPT_BACKUP_INSTALL_ID = 'policy:169';
    const onboarding = async () => (await t.request('GET', '/onboarding', { token: t.tokens.user })).body.onboarding;
    const task = (script, task_result) => ({ actions: [{ type: 'script', script }], task_result });
    t.fake.agents.push(newPc('AV-TRACKED'));
    t.fake.agentTasks = { 'AV-TRACKED': [task(168, { status: 'pending', last_run: null, retcode: null }), task(169, { last_run: new Date(), retcode: 1061 })] };
    await sync();
    assert.equal(installs().length, 6);
    assert.deepEqual([(await state('AV-TRACKED')).antivirus.status, (await state('AV-TRACKED')).backup.status], ['started', 'installed']);
    // The setup page is told since when the running install has been going.
    assert.ok(Date.now() - new Date((await onboarding()).installStarted.antivirus).getTime() < 60000);
    assert.equal((await onboarding()).installStarted.backup, null);
    assert.deepEqual([(await onboarding()).installs.backup, (await onboarding()).steps.backup], ['installed', true]);
    t.fake.agentTasks['AV-TRACKED'][0].task_result = { last_run: new Date(), retcode: 1 };
    await sync();
    assert.equal((await state('AV-TRACKED')).antivirus.status, 'failed');
    assert.equal((await onboarding()).installs.antivirus, 'failed');

    // The customer asks for another try: now the portal runs the script itself
    // and reads the result from the computer's history.
    const retry = (kind) => t.request('POST', `/onboarding/installs/${kind}/retry`, { token: t.tokens.user });
    assert.equal((await retry('nonsense')).status, 400);
    assert.equal((await retry('backup')).status, 409); // nothing failed there
    assert.equal((await retry('antivirus')).body.onboarding.installs.antivirus, 'installing');
    await sync();
    assert.deepEqual(t.fake.calls.filter((c) => c[0] === 'runScript' && c[2] === 168).map((c) => c[1]), ['AV-TRACKED']);
    assert.equal((await state('AV-TRACKED')).antivirus.status, 'started');
    t.fake.agentHistory = { 'AV-TRACKED': [{ type: 'script_run', script: 168, time: new Date(), script_results: { retcode: 0 } }] };
    await sync();
    assert.equal((await state('AV-TRACKED')).antivirus.status, 'installed');
    assert.equal((await onboarding()).steps.antivirus, true);
    t.fake.agentTasks = {};
    t.fake.agentHistory = {};
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID = '';
    process.env.RMM_SCRIPT_BACKUP_INSTALL_ID = '';
  } finally {
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID_MAC = '';
    process.env.RMM_SCRIPT_ANTIVIRUS_INSTALL_ID = '';
    process.env.RMM_SCRIPT_BACKUP_INSTALL_ID = '';
    t.fake.agents.splice(0, t.fake.agents.length, ...t.fake.agents.filter((a) => !a.agent_id.startsWith('AV-')));
    await DeviceAntivirus.deleteMany({ user: t.ids.user });
    await UserManagement.updateOne({ _id: t.ids.user }, { $set: { plan: 'free', computers: 1 }, $unset: { onboarding: 1 } });
    await sync();
  }
});

test('alerts: silent baseline, then new problems, then auto-resolve', async () => {
  const device = await RmmDevice.create({
    agentId: 'ALERT-1', siteId: t.TEST_SITE, user: t.ids.user, hostname: 'alert-pc', status: 'online', lastSeen: new Date(),
    metricsUpdatedAt: new Date(), checks: [{ checkId: 1, checkType: 'diskspace', title: 'Disk', status: 'failing', severity: 'warning' }],
  });
  assert.equal((await evaluateDeviceAlerts(device, { checksKnown: true })).length, 0);
  device.alertsInitializedAt = new Date();
  device.checks.push({ checkId: 2, checkType: 'memory', title: 'Memory', status: 'failing', severity: 'error' });
  assert.equal((await evaluateDeviceAlerts(device, { checksKnown: true })).length, 1);
  device.checks = [];
  await evaluateDeviceAlerts(device, { checksKnown: false });
  assert.equal(await RmmAlert.countDocuments({ agentId: 'ALERT-1', status: 'open' }), 2);
  await evaluateDeviceAlerts(device, { checksKnown: true });
  assert.equal(await RmmAlert.countDocuments({ agentId: 'ALERT-1', status: 'open' }), 0);
  await RmmDevice.deleteOne({ agentId: 'ALERT-1' });
});

test('an ended paid plan gets a 7-day grace period, then moves to Free', async () => {
  const day = 86400000;
  await activatePlan({ userId: t.ids.user, plan: await Plan.findOne({ name: 'home-starter' }) });
  await Subscription.updateOne({ user: t.ids.user }, { $set: { nextRenewalDate: new Date(Date.now() - day) } });
  await runSubscriptionLifecycle();
  let sub = await Subscription.findOne({ user: t.ids.user }).lean();
  assert.equal(sub.status, 'expired');
  assert.equal(Math.round((sub.graceUntil - Date.now()) / day), 7);
  assert.equal((await UserManagement.findById(t.ids.user).lean()).plan, 'home-starter');

  await Subscription.updateOne({ user: t.ids.user }, { $set: { graceUntil: new Date(Date.now() - 1000) } });
  await runSubscriptionLifecycle();
  sub = await Subscription.findOne({ user: t.ids.user }).populate('plan').lean();
  assert.equal(sub.plan.name, 'free');
  assert.equal((await UserManagement.findById(t.ids.user).lean()).plan, 'free');
  assert.ok(mongoose.connection.readyState === 1);
});

test('a removal refused by Tactical (missing permission) shows a friendly message and changes nothing', async () => {
  await link(t.TEST_SITE);
  const tacticalService = require('../src/services/tacticalRmm.service');
  const original = tacticalService.uninstallAgent;
  tacticalService.uninstallAgent = async () => {
    throw Object.assign(new Error('[tacticalRmm] DELETE failed: HTTP 403'), { response: { status: 403 } });
  };
  const res = await t.request('DELETE', '/devices/A-TEST-WIN', { token: t.tokens.user });
  tacticalService.uninstallAgent = original;
  assert.equal(res.status, 503);
  assert.match(res.body.message, /contact support/i);
  assert.equal((await RmmDevice.findOne({ agentId: 'A-TEST-WIN' }).lean()).removedAt, null);
});
