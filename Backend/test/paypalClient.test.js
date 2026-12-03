const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { PAYPAL_CLIENT_ID: 'id-123', PAYPAL_CLIENT_SECRET: 'secret-456', PAYPAL_MODE: '' });
const { client, http } = require('../src/utils/paypal');

// The network is faked at axios' adapter: every request PayPal would receive is recorded.
const sent = [];
let reply = () => ({ status: 201, data: { id: 'ORDER-9' } });
http.defaults.adapter = async (config) => {
  sent.push(config);
  const { status, data } = config.url === '/v1/oauth2/token'
    ? { status: 200, data: { access_token: `token-${sent.filter((c) => c.url === '/v1/oauth2/token').length}`, expires_in: 3600 } }
    : reply(config);
  const response = { status, data, headers: {}, config, statusText: '' };
  if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { response, config, isAxiosError: true });
  return response;
};
const calls = (url) => sent.filter((c) => c.url === url);

test('uses the Sandbox, signs in once and reuses the token', async () => {
  assert.equal(http.defaults.baseURL, 'https://api-m.sandbox.paypal.com');
  const first = await client.execute({ path: '/v2/checkout/orders', body: { intent: 'CAPTURE' } });
  assert.deepEqual(first, { statusCode: 201, result: { id: 'ORDER-9' } });
  await client.execute({ path: '/v2/checkout/orders/ORDER-9/capture', requestId: 'capture-ORDER-9' });

  assert.equal(calls('/v1/oauth2/token').length, 1);
  assert.deepEqual(calls('/v1/oauth2/token')[0].auth, { username: 'id-123', password: 'secret-456' });
  assert.equal(calls('/v1/oauth2/token')[0].data, 'grant_type=client_credentials');

  const [create] = calls('/v2/checkout/orders');
  assert.equal(create.method, 'post');
  assert.equal(create.headers.Authorization, 'Bearer token-1');
  assert.equal(JSON.parse(create.data).intent, 'CAPTURE');
  assert.equal(create.headers['PayPal-Request-Id'], undefined);

  const [capture] = calls('/v2/checkout/orders/ORDER-9/capture');
  assert.equal(capture.headers['PayPal-Request-Id'], 'capture-ORDER-9');
  assert.equal(capture.data, '{}'); // PayPal requires a JSON body, even an empty one
});

test("PayPal's error body is the message, without credentials", async () => {
  reply = () => ({ status: 422, data: { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'INSTRUMENT_DECLINED' }] } });
  await assert.rejects(client.execute({ path: '/v2/checkout/orders/X/capture' }), (error) => {
    assert.match(error.message, /INSTRUMENT_DECLINED/);
    assert.equal(error.statusCode, 422);
    assert.doesNotMatch(JSON.stringify(error) + error.message + error.stack, /secret-456|token-1/);
    return true;
  });
});

test('a rejected token is dropped and a new one is requested', async () => {
  reply = () => ({ status: 401, data: { error: 'invalid_token' } });
  await assert.rejects(client.execute({ path: '/v2/checkout/orders' }));
  reply = () => ({ status: 201, data: { id: 'ORDER-10' } });
  await client.execute({ path: '/v2/checkout/orders' });
  assert.equal(calls('/v1/oauth2/token').length, 2);
  assert.equal(sent.at(-1).headers.Authorization, 'Bearer token-2');
});
