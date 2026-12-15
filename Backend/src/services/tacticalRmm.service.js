const rmm = require('../utils/tacticalRmmClient');

exports.listAgents = async () => {
  const response = await rmm.get("/agents/?detail=true");
  return response.data;
};

// A single Windows .exe that installs the agent and enrols it in `site` when
// opened (Tactical's "dynamically generated exe"). The plain agent download
// from generateInstaller() does not enrol anything on its own: opened by hand it
// only reports "Agent: Not Installed".
exports.generateInstallerFile = async ({ client, site, goarch = 'amd64', agenttype = 'workstation', rdp = 0, ping = 0, power = 0 }) => {
  const { data } = await rmm.post('/agents/installer/', {
    installMethod: 'exe',
    client: Number(client),
    site: Number(site),
    expires: 1,
    agenttype,
    api: process.env.TACTICALRMM_BASE_URL,
    fileName: `trmm-client${client}-site${site}-${agenttype}-${goarch}.exe`,
    goarch,
    ping: ping ? 1 : 0,
    plat: 'windows',
    power: power ? 1 : 0,
    rdp: rdp ? 1 : 0,
  }, { responseType: 'arraybuffer', timeout: 120000 }); // Tactical builds the file on request
  const file = Buffer.from(data);
  // Windows programs start with "MZ"; anything else is an error message.
  if (file.length < 1024 || file.subarray(0, 2).toString('latin1') !== 'MZ') {
    throw new Error(`Tactical RMM did not return an installer: ${file.subarray(0, 200).toString('utf8')}`);
  }
  return file;
};

// Tactical's own Linux install script (downloads the agent and the remote
// control agent, enrols the computer in `site`, creates the system service).
exports.generateLinuxInstallScript = async ({ client, site, goarch = 'amd64', agenttype = 'workstation' }) => {
  const { data } = await rmm.post('/agents/installer/', {
    installMethod: 'bash',
    client: Number(client),
    site: Number(site),
    expires: 1,
    agenttype,
    api: process.env.TACTICALRMM_BASE_URL,
    fileName: `trmm-client${client}-site${site}-${agenttype}-${goarch}.sh`,
    goarch,
    ping: 0,
    plat: 'linux',
    power: 0,
    rdp: 0,
  }, { responseType: 'text', transformResponse: (body) => body });
  const script = String(data);
  if (!script.startsWith('#!') || !script.includes('-m install')) {
    throw new Error(`Tactical RMM did not return an install script: ${script.slice(0, 200)}`);
  }
  return script;
};

exports.listAgentsByClient = async (clientId, { detail = true } = {}) => {
  const response = await rmm.get(`/agents/?client=${Number(clientId)}${detail ? '&detail=true' : ''}`);
  return response.data;
};

// Tactical RMM uninstalls the agent from the computer and deletes its record.
// Callers must check ownership and the write safety lock first.
exports.uninstallAgent = async (agentId) => {
  const { data } = await rmm.delete(`/agents/${agentId}/`);
  return data;
};

exports.listAgentsBySite = async (siteId) => {
  const response = await rmm.get(`/agents/?site=${Number(siteId)}&detail=true`);
  return response.data;
};

exports.createSite = async (clientId, name) => {
  await rmm.post('/clients/sites/', { site: { client: Number(clientId), name }, custom_fields: [] });
  const sites = await exports.listSites(clientId);
  return sites.find((s) => s.name === name) || null;
};

exports.getAgent = async (agentId) => {
  const response = await rmm.get(`/agents/${agentId}/`);
  return response.data;
};

exports.getAgentSoftware = async (agentId) => {
  const { data } = await rmm.get(`/software/${agentId}/`);
  return Array.isArray(data) ? data : data?.software || [];
};

exports.getAgentWinUpdates = async (agentId) => {
  const { data } = await rmm.get(`/winupdate/${agentId}/`);
  return Array.isArray(data) ? data : data?.winupdates || [];
};

exports.getAgentChecks = async (agentId) => {
  const response = await rmm.get(`/agents/${agentId}/checks/`);
  return response.data;
};

exports.listSites = async (clientId) => {
  // Tactical RMM exposes a client's Sites in the client list. Some releases
  // do not implement /clients/:id/sites/, which otherwise returns HTML 404.
  const { data } = await rmm.get('/clients/');
  const client = Array.isArray(data) && data.find((item) => Number(item.id) === Number(clientId));
  return Array.isArray(client?.sites) ? client.sites : [];
};

// The automation tasks on one computer (its own and its policy's), each with
// the result of its last run there.
exports.getAgentTasks = async (agentId) => {
  const { data } = await rmm.get(`/agents/${agentId}/tasks/`);
  return Array.isArray(data) ? data : [];
};

// What was run on one computer, oldest first; a finished script run carries
// its exit code in script_results.retcode.
exports.getAgentHistory = async (agentId) => {
  const { data } = await rmm.get(`/agents/${agentId}/history/`);
  return Array.isArray(data) ? data : [];
};

// A script saved in Tactical's Script Manager, with its own variables and time limit.
exports.getScript = async (scriptId) => {
  const { data } = await rmm.get(`/scripts/${scriptId}/`);
  return data;
};

// envVars: "NAME=value" lines; Tactical fills in {{global.x}} / {{client.x}} itself.
exports.runScript = async (agentId, scriptId, args = [], timeout = 90, envVars = []) => {
  const { data } = await rmm.post(`/agents/${agentId}/runscript/`, {
    output: 'forget',
    emails: [],
    emailMode: 'default',
    custom_field: null,
    save_all_output: false,
    script: scriptId,
    args,
    env_vars: envVars,
    run_as_user: false,
    timeout,
  });
  return data;
};

exports.runCommand = async (agentId, cmd, shell = 'powershell', timeout = 30) => {
  const { data } = await rmm.post(`/agents/${agentId}/cmd/`, { shell, cmd, timeout });
  return data;
};

exports.generateInstaller = async ({
  client,
  site,
  plat = 'windows',
  goarch = 'amd64',
  agenttype = 'workstation',
  expires = 1, // hours; a leaked install link stops working quickly
  rdp = 0,
  ping = 0,
  power = 0,
}) => {
  const { data } = await rmm.post('/agents/installer/', {
    installMethod: 'manual',
    client: Number(client),
    site: Number(site),
    expires,
    agenttype,
    api: process.env.TACTICALRMM_BASE_URL,
    fileName: `trmm-client${client}-site${site}-${agenttype}-${goarch}`,
    goarch,
    ping: ping ? 1 : 0,
    plat,
    power: power ? 1 : 0,
    rdp: rdp ? 1 : 0,
  });
  return data;
};
