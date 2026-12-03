const tacticalService = require('../services/tacticalRmm.service');
const gz = require('./gravityZoneClient');
const { isStaff, STAFF_ROLES } = require('../middleware/auth.middleware');
const { getRmmClientId, getUserSiteId } = require('./rmmTenancy');

// Ownership comes from the Tactical RMM Site linked to the user's account.
// Typed serial numbers or device names are never trusted: anyone could type
// another customer's serial. Staff see every device in our Client.

const normalize = (value) => String(value || '').trim().toLowerCase().replace(/\.(local|lan)$/, '');

// Staff ownership checks only need to know which Sites are in our Client; that
// changes rarely, so it's cached briefly to save a Tactical call per request.
const SITE_CACHE_MS = 60 * 1000;
let siteCache = { ids: null, at: 0 };
const clientSiteIds = async () => {
  if (!siteCache.ids || Date.now() - siteCache.at > SITE_CACHE_MS) {
    const sites = await tacticalService.listSites(getRmmClientId());
    siteCache = { ids: new Set(sites.map((s) => s.id)), at: Date.now() };
  }
  return siteCache.ids;
};

// RMM agents the requester may see.
const agentsForUser = async (req) => {
  if (isStaff(req)) return tacticalService.listAgentsByClient(getRmmClientId());
  const siteId = await getUserSiteId(req.user.id);
  return siteId ? tacticalService.listAgentsBySite(siteId) : [];
};

// `agent` must be a full agent detail: `site` is the numeric Site id
// (`client` there is the Client's name, so staff access is checked via Sites).
const userOwnsAgent = async (req, agent) => {
  if (!agent) return false;
  if (isStaff(req)) return (await clientSiteIds()).has(Number(agent.site));
  const siteId = await getUserSiteId(req.user.id);
  return Boolean(siteId) && Number(agent.site) === Number(siteId);
};

// GravityZone endpoints `user` ({ id, role }) verifiably owns. GravityZone has
// no link to our accounts, so an endpoint counts as the customer's only when
// its name matches an RMM agent in their own Site AND that name is unambiguous:
// no agent in another customer's Site and no second GravityZone endpoint uses
// it. Hostnames, IP addresses and endpoint ids sent by the browser are never
// proof on their own. Staff may act on every endpoint in our company.
const ownedEndpointsForUser = async (user) => {
  const endpoints = await gz.getAllEndpoints({ parentId: process.env.CYBERSHIELD_SOLO_ID, isManaged: true });
  if (STAFF_ROLES.includes(user?.role)) return endpoints;

  const siteId = user?.id && await getUserSiteId(user.id);
  if (!siteId) return [];
  const [mine, everyone] = await Promise.all([
    tacticalService.listAgentsBySite(siteId),
    tacticalService.listAgentsByClient(getRmmClientId()),
  ]);
  const myAgentIds = new Set(mine.map((a) => a.agent_id));
  const myNames = new Set(mine.map((a) => normalize(a.hostname)).filter(Boolean));
  const otherNames = new Set(everyone.filter((a) => !myAgentIds.has(a.agent_id)).map((a) => normalize(a.hostname)));
  const nameCount = new Map();
  for (const e of endpoints) nameCount.set(normalize(e.name), (nameCount.get(normalize(e.name)) || 0) + 1);

  return endpoints.filter((e) => {
    const name = normalize(e.name);
    return myNames.has(name) && !otherNames.has(name) && nameCount.get(name) === 1;
  });
};

const userOwnsEndpoint = async (user, endpointId) =>
  Boolean(endpointId) && (await ownedEndpointsForUser(user)).some((e) => String(e.id) === String(endpointId));

// Keeps only the endpoints the requester owns (see ownedEndpointsForUser).
const filterEndpointsForUser = async (req, endpoints) => {
  if (isStaff(req)) return endpoints;
  const owned = new Set((await ownedEndpointsForUser(req.user)).map((e) => String(e.id)));
  return endpoints.filter((e) => owned.has(String(e.id)));
};

module.exports = { agentsForUser, userOwnsAgent, filterEndpointsForUser, ownedEndpointsForUser, userOwnsEndpoint };
