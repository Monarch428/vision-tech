// Two companies side by side: neither may see or act on the other's devices,
// endpoints, sites or members. Runs against the real routes and database with
// faked Tactical RMM / GravityZone.
process.env.ENABLE_COMPANY_PILOT = 'true'; // the company API is opt-in (staging pilot)

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');
const gz = require('../src/utils/gravityZoneClient');
const tacticalService = require('../src/services/tacticalRmm.service');
const AuthUser = require('../src/models/auth/User');
const Plan = require('../src/models/subscription/Plan');
const Subscription = require('../src/models/subscription/Subscription');
const Company = require('../src/models/company/Company');
const CompanyMember = require('../src/models/company/CompanyMember');
const CompanyProviderAccount = require('../src/models/company/CompanyProviderAccount');
const { activatePlan } = require('../src/utils/planActivation');

const GZ = { A: 'gz-company-a', B: 'gz-company-b' };
let t, a, b, viewer, outsider;

const makeCustomer = async (email, { paid = true } = {}) => {
  const user = await AuthUser.create({ name: email, email, password: 'Start@12345', role: 'user', isActive: true });
  if (paid) await activatePlan({ userId: user._id, plan: await Plan.findOne({ name: 'home-starter' }) });
  const token = (await t.request('POST', '/auth/login', { body: { email, password: 'Start@12345' } })).body.token;
  return { id: String(user._id), token };
};

// Each company has its own Tactical RMM client and its own GravityZone company.
const makeCompany = async (name, owner, clientId, siteId, gzCompany) => {
  // Paying already created the customer's company and made them its owner;
  // staff then allocate the provider scope.
  const company = await Company.findOneAndUpdate({ billingUser: owner.id }, { $set: { name } }, { returnDocument: 'after' });
  assert.equal((await CompanyMember.findOne({ user: owner.id }).lean()).role, 'owner');
  const common = { company: company._id, verifiedAt: new Date(), assignedBy: t.ids.admin };
  await CompanyProviderAccount.create({ ...common, provider: 'tactical-rmm', externalId: String(clientId), siteIds: [siteId] });
  await CompanyProviderAccount.create({ ...common, provider: 'bitdefender', externalId: gzCompany });
  return company;
};

before(async () => {
  t = await startTestServer();
  await Promise.all([Company.init(), CompanyMember.init(), CompanyProviderAccount.init()]);
  // GravityZone answers per company, as the real API does.
  gz.getEndpointsList = async ({ companyId } = {}) => ({
    items: t.fake.agents
      .filter((agent) => (companyId === GZ.A ? agent.site === t.TEST_SITE : companyId === GZ.B ? agent.site === t.OTHER_SITE : false))
      .map((agent) => ({ id: `gz-${agent.agent_id}`, name: agent.hostname })),
  });
  gz.createScanTask = async ({ endpointId, companyId }) => { t.fake.calls.push(['createScanTask', endpointId, companyId]); return { taskId: 'task-1' }; };

  a = await makeCustomer('owner-a@test.local');
  b = await makeCustomer('owner-b@test.local');
  viewer = await makeCustomer('viewer-a@test.local', { paid: false });
  outsider = await makeCustomer('nobody@test.local', { paid: false });
  a.company = await makeCompany('Company A', a, 12, t.TEST_SITE, GZ.A);
  b.company = await makeCompany('Company B', b, 34, t.OTHER_SITE, GZ.B);
  await CompanyMember.create({ company: a.company._id, user: viewer.id, role: 'viewer' });
});
after(async () => { await t.close(); });

const as = (who) => (method, path, body) => t.request(method, `/companies${path}`, { token: who.token, body });

test('each company sees only its own workspace, devices and endpoints', async () => {
  for (const [who, name, agents] of [[a, 'Company A', ['A-TEST-WIN']], [b, 'Company B', ['A-OTHER-MAC', 'A-OTHER-WIN']]]) {
    const me = await as(who)('GET', '/me');
    assert.equal(me.body.name, name);
    assert.equal(me.body.id, String(who.company._id));
    const devices = await as(who)('GET', '/me/devices');
    assert.deepEqual(devices.body.devices.map((d) => d.agent_id).sort(), agents);
    const endpoints = await as(who)('GET', '/me/antivirus/endpoints');
    assert.deepEqual(endpoints.body.endpoints.map((e) => e.id).sort(), agents.map((id) => `gz-${id}`));
  }
});

test("a company cannot read or act on the other company's devices, sites or endpoints", async () => {
  assert.equal((await as(a)('GET', '/me/devices/A-OTHER-WIN')).status, 403);
  assert.equal((await as(b)('GET', '/me/devices/A-TEST-WIN')).status, 403);
  assert.equal((await as(a)('GET', '/me/devices/A-TEST-WIN')).status, 200);

  t.fake.calls.length = 0;
  assert.equal((await as(a)('POST', '/me/devices/generate-installer', { clientId: 12, siteId: t.OTHER_SITE })).status, 403);
  assert.equal((await as(a)('POST', '/me/devices/generate-installer', { clientId: 34, siteId: t.TEST_SITE })).status, 403);
  assert.equal((await as(a)('POST', '/me/antivirus/scans', { endpointId: 'gz-A-OTHER-WIN' })).status, 403);
  assert.equal((await as(b)('POST', '/me/antivirus/scans', { endpointId: 'gz-A-TEST-WIN' })).status, 403);
  assert.deepEqual(t.fake.calls, []); // nothing reached Tactical RMM or GravityZone

  assert.equal((await as(a)('POST', '/me/devices/generate-installer', { clientId: 12, siteId: t.TEST_SITE })).status, 200);
  assert.equal((await as(a)('POST', '/me/antivirus/scans', { endpointId: 'gz-A-TEST-WIN' })).status, 202);
  assert.deepEqual(t.fake.calls, [['generateInstaller', t.TEST_SITE], ['createScanTask', 'gz-A-TEST-WIN', GZ.A]]);
});

test('ids in the request never widen the scope', async () => {
  // There is no way to name another company: the workspace always comes from the caller's membership.
  const devices = await t.request('GET', `/companies/me/devices?companyId=${b.company._id}&siteId=${t.OTHER_SITE}`, { token: a.token });
  assert.deepEqual(devices.body.devices.map((d) => d.agent_id), ['A-TEST-WIN']);
  assert.equal((await as(a)('PUT', `/${b.company._id}/members/${a.id}`, { role: 'admin' })).status, 403);
  assert.equal((await as(a)('PUT', `/${a.company._id}/providers/tactical-rmm`, { clientId: 12, siteIds: [t.OTHER_SITE] })).status, 403);
  assert.equal((await as(a)('POST', '/migration/legacy', { apply: true })).status, 403);
});

test('membership, role and payment gate access', async () => {
  // Not in any company.
  assert.equal((await as(outsider)('GET', '/me')).status, 404);
  assert.equal((await as(outsider)('GET', '/me/devices')).status, 404);

  // A viewer of company A reads A's data (paid by its owner) but cannot change anything.
  assert.deepEqual((await as(viewer)('GET', '/me/devices')).body.devices.map((d) => d.agent_id), ['A-TEST-WIN']);
  t.fake.calls.length = 0;
  assert.equal((await as(viewer)('POST', '/me/antivirus/scans', { endpointId: 'gz-A-TEST-WIN' })).status, 403);
  assert.equal((await as(viewer)('POST', '/me/devices/generate-installer', { clientId: 12, siteId: t.TEST_SITE })).status, 403);
  assert.deepEqual(t.fake.calls, []);

  // One person belongs to one company: a member of A cannot also be put in B.
  const admin = { token: t.tokens.admin };
  assert.equal((await as(admin)('PUT', `/${b.company._id}/members/${viewer.id}`, { role: 'member' })).status, 409);

  // Company B stops paying: its members lose provider access; company A is unaffected.
  await Subscription.updateMany({ user: b.id }, { $set: { status: 'paused' } });
  assert.equal((await as(b)('GET', '/me/devices')).status, 403);
  assert.equal((await as(b)('GET', '/me')).body.paid, false);
  assert.equal((await as(a)('GET', '/me/devices')).status, 200);
});

test("a site or GravityZone company can only ever be allocated to one company", async () => {
  const common = { verifiedAt: new Date(), assignedBy: t.ids.admin };
  await assert.rejects(
    CompanyProviderAccount.updateOne({ company: b.company._id, provider: 'tactical-rmm' }, { $set: { siteIds: [t.OTHER_SITE, t.TEST_SITE] } }),
    /duplicate key/,
  );
  const third = await Company.create({ name: 'Company C', billingUser: outsider.id });
  await assert.rejects(
    CompanyProviderAccount.create({ ...common, company: third._id, provider: 'bitdefender', externalId: GZ.A }),
    /duplicate key/,
  );
});
