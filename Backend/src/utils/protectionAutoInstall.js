const RmmDevice = require('../models/rmm/RmmDevice');
const DeviceAntivirus = require('../models/tools/deviceAntivirus');
const tacticalService = require('../services/tacticalRmm.service');
const { isSiteWritable } = require('./rmmTenancy');
const { isPaid } = require('./onboarding');
const notifyStaff = require('./notifyStaff');
const systemLogger = require('./systemLogger');

// Installs the antivirus (Bitdefender) and the backup (Axcient) on a customer's
// computer once its RMM agent has connected, so the customer only has to
// install the agent. The installing is done by NVT's own deployment scripts in
// Tactical RMM's Script Manager; this only starts them. Each system has its own
// scripts (Windows, macOS, Linux); one that is not configured here is not run.
//
// Only computers that enrol after this is switched on are touched, and only
// for paying customers who came through the sign-up flow: a computer that was
// already in Tactical RMM is never changed.
const INSTALLS = {
  antivirus: { env: 'RMM_SCRIPT_ANTIVIRUS_INSTALL_ID', label: 'Antivirus' },
  backup: { env: 'RMM_SCRIPT_BACKUP_INSTALL_ID', label: 'Backup' },
};
const MAX_ATTEMPTS = 3;

// Windows uses the plain setting; macOS and Linux add _MAC / _LINUX.
const SUFFIX = { windows: '', darwin: '_MAC', linux: '_LINUX' };
const setting = (kind, platform) => (platform in SUFFIX ? String(process.env[INSTALLS[kind].env + SUFFIX[platform]] || '').trim() : '');
const scriptId = (kind, platform) => Number(setting(kind, platform)) || null;
// "policy" instead of a script id: a Tactical automation policy already installs
// it on every new computer, so the portal tells the customer and follows the
// antivirus, but starts nothing itself (it would be installed twice).
// "policy:168" also names the script the policy's task runs, so the portal can
// read that task's result for the computer and show it to the customer.
const policy = (kind, platform) => setting(kind, platform).match(/^policy(?::(\d+))?$/i);
const byPolicy = (kind, platform) => Boolean(policy(kind, platform));
const policyScript = (kind, platform) => Number(policy(kind, platform)?.[1]) || null;
// NVT's deployment scripts end with this code when the product was already there.
const ALREADY_INSTALLED = 1061;
const DAY = 24 * 60 * 60 * 1000;
const configured = (platform) => Object.keys(INSTALLS).filter((kind) => scriptId(kind, platform) || byPolicy(kind, platform));

// What is installed automatically on each system, e.g. { windows: ['antivirus',
// 'backup'], darwin: ['antivirus'], linux: [] }. The setup page uses it to tell
// the customer what they still have to do themselves.
const autoInstallsByPlatform = () => Object.fromEntries(Object.keys(SUFFIX).map((platform) => [platform, configured(platform)]));

// Called by the device sync for an agent it has just seen for the first time.
const queueProtectionInstall = async (agentId, platform, user) => {
  const kinds = configured(platform);
  if (!kinds.length) return;
  if (!user?.onboarding?.required || !isPaid(user)) return;
  await RmmDevice.updateOne(
    { agentId },
    { $set: Object.fromEntries(kinds.map((kind) => [`autoInstall.${kind}.status`, 'pending'])) }
  );
};

// The Self-Help antivirus page follows this record until GravityZone reports the computer.
const trackAntivirus = async (device) => {
  const record = (await DeviceAntivirus.findOne({ user: device.user })) || new DeviceAntivirus({ user: device.user });
  if (record.installStatus === 'installed') return;
  Object.assign(record, { rmmAgentId: device.agentId, hostname: device.hostname, installStatus: 'installing', installStartedAt: new Date(), installError: null });
  await record.save();
};

// Finds out how the installs that were started in the last day ended, so the
// setup page can say "installed" or offer another try. An install by Tactical's
// policy reports through that policy's task; one the portal started itself
// (its own script, or another try) is in the computer's script history. One
// that has not finished has no result yet and is asked about again next time.
const trackInstalls = async () => {
  const kinds = Object.keys(INSTALLS);
  const devices = await RmmDevice.find({
    $or: kinds.map((kind) => ({ [`autoInstall.${kind}.status`]: 'started', [`autoInstall.${kind}.lastAttemptAt`]: { $gt: new Date(Date.now() - DAY) } })),
    removedAt: null, user: { $ne: null },
  });
  for (const device of devices) {
    const trackedScript = (kind) => scriptId(kind, device.platform) || policyScript(kind, device.platform);
    const waiting = kinds.filter((kind) => device.autoInstall[kind].status === 'started' && trackedScript(kind));
    if (!waiting.length) continue;
    const name = String(device.hostname || device.agentId).replace(/[<>&]/g, '');
    for (const kind of waiting) {
      const id = trackedScript(kind);
      const { retry, lastAttemptAt } = device.autoInstall[kind];
      let retcode;
      if (byPolicy(kind, device.platform) && !retry) {
        const tasks = await tacticalService.getAgentTasks(device.agentId).catch(() => []);
        const result = tasks.find((task) => (task.actions || []).some((action) => Number(action.script) === id))?.task_result;
        if (result?.last_run) retcode = result.retcode;
      } else {
        // Tactical notes the run a moment before the portal notes having asked for it.
        const since = new Date(lastAttemptAt).getTime() - 60 * 1000;
        const history = await tacticalService.getAgentHistory(device.agentId).catch(() => []);
        retcode = history.filter((run) => run.type === 'script_run' && Number(run.script) === id && new Date(run.time).getTime() >= since).pop()?.script_results?.retcode;
      }
      if (typeof retcode !== 'number') continue;
      const { label } = INSTALLS[kind];
      const ok = retcode === 0 || retcode === ALREADY_INSTALLED;
      device.autoInstall[kind].status = ok ? 'installed' : 'failed';
      device.autoInstall[kind].error = ok ? null : `The install script ended with code ${retcode}`;
      await device.save();
      await systemLogger({ type: ok ? 'info' : 'error', action: ok ? 'PROTECTION_AUTO_INSTALL_DONE' : 'PROTECTION_AUTO_INSTALL_ERROR', user: device.user, details: `${label} on ${name}: install script #${id} ended with code ${retcode}`, module: 'rmm' });
      if (!ok) {
        await notifyStaff({
          subject: `${label} was not installed automatically: ${name}`,
          html: `<p>The script that installs the ${label.toLowerCase()} on <strong>${name}</strong> ended with code ${retcode}.</p><p>Its output is in Tactical RMM, under the computer's Tasks and History.</p><p>The customer can ask for another try from their setup page; please check the computer if that fails too.</p>`,
        });
      }
    }
  }
};

// The customer's "Install it now" after a failed install: the portal runs the
// install script on their computer itself (also where Tactical's policy did
// the first try). Returns how many computers will be tried again.
const retryProtectionInstall = async (userId, kind) => {
  const devices = await RmmDevice.find({ user: userId, removedAt: null, [`autoInstall.${kind}.status`]: 'failed' });
  let count = 0;
  for (const device of devices) {
    if (!scriptId(kind, device.platform) && !policyScript(kind, device.platform)) continue;
    device.autoInstall[kind] = { status: 'pending', attempts: 0, lastAttemptAt: null, error: null, retry: true };
    await device.save();
    count += 1;
  }
  return count;
};

// Called at the end of every device sync. A computer that is offline simply
// waits for a later run; a script that cannot be started MAX_ATTEMPTS times is
// handed to staff. The scripts take several minutes and are not waited for:
// their result is in Tactical RMM's history for the computer.
const installPendingProtection = async () => {
  const devices = await RmmDevice.find({
    $or: Object.keys(INSTALLS).map((kind) => ({ [`autoInstall.${kind}.status`]: 'pending' })),
    removedAt: null, overLimit: false, status: 'online', user: { $ne: null },
  });

  const scripts = {}; // Tactical's own settings for each script (its variables and time limit)
  for (const device of devices.filter((d) => isSiteWritable(d.siteId))) {
    const name = String(device.hostname || device.agentId).replace(/[<>&]/g, '');
    for (const kind of configured(device.platform).filter((k) => device.autoInstall[k].status === 'pending')) {
      const { label } = INSTALLS[kind];
      const attempts = device.autoInstall[kind].attempts + 1;
      try {
        const { retry } = device.autoInstall[kind];
        const id = scriptId(kind, device.platform) || (retry ? policyScript(kind, device.platform) : null);
        if (id) {
          const script = scripts[id] || (scripts[id] = await tacticalService.getScript(id));
          await tacticalService.runScript(device.agentId, script.id, script.args || [], script.default_timeout || 900, script.env_vars || []);
        }
        device.autoInstall[kind] = { status: 'started', attempts, lastAttemptAt: new Date(), error: null, retry };
        await device.save();
        if (kind === 'antivirus') await trackAntivirus(device);
        await systemLogger({ type: 'info', action: 'PROTECTION_AUTO_INSTALL_STARTED', user: device.user, details: `${label} install started on ${name} (${id ? `script #${id}` : 'by Tactical policy'})`, module: 'rmm' });
      } catch (error) {
        const failed = attempts >= MAX_ATTEMPTS;
        device.autoInstall[kind] = { status: failed ? 'failed' : 'pending', attempts, lastAttemptAt: new Date(), error: String(error.message).slice(0, 300), retry: device.autoInstall[kind].retry };
        await device.save();
        await systemLogger({ type: failed ? 'error' : 'warning', action: 'PROTECTION_AUTO_INSTALL_ERROR', user: device.user, details: `${label} on ${name} (attempt ${attempts}): ${error.message}`.slice(0, 500), module: 'rmm' });
        if (failed) {
          await notifyStaff({
            subject: `${label} could not be installed automatically: ${name}`,
            html: `<p>The ${label.toLowerCase()} install could not be started on <strong>${name}</strong> after ${attempts} attempts.</p><p>${String(error.message).slice(0, 300).replace(/[<>&]/g, '')}</p><p>Please install it for the customer.</p>`,
          });
        }
      }
    }
  }
  await trackInstalls();
};

module.exports = { queueProtectionInstall, installPendingProtection, autoInstallsByPlatform, retryProtectionInstall, INSTALLS };
