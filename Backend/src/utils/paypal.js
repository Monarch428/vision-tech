const axios = require('axios');

// PayPal REST API (Orders v2, Payments v2, webhook verification), called
// directly. This replaces the deprecated @paypal/checkout-server-sdk.
// PAYPAL_MODE=live switches to real payments; anything else stays on Sandbox.
const baseURL = (process.env.PAYPAL_MODE || '').toLowerCase() === 'live'
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

const http = axios.create({ baseURL, timeout: 20000 });

// Errors carry PayPal's own response as the message (callers match on issue
// codes such as INSTRUMENT_DECLINED) and never the request's credentials.
const toError = (error) => {
  const data = error.response?.data;
  const failure = new Error(data ? (typeof data === 'string' ? data : JSON.stringify(data)) : `PayPal request failed: ${error.message}`);
  failure.statusCode = error.response?.status || null;
  return failure;
};

// App access token, reused until shortly before it expires.
let cached = { token: null, expiresAt: 0 };
const accessToken = async () => {
  if (cached.token && Date.now() < cached.expiresAt) return cached.token;
  const { PAYPAL_CLIENT_ID: id, PAYPAL_CLIENT_SECRET: secret } = process.env;
  if (!id || !secret) throw new Error('PayPal is not configured (PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET)');
  try {
    const { data } = await http.post('/v1/oauth2/token', 'grant_type=client_credentials', {
      auth: { username: id, password: secret },
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    cached = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) - 60) * 1000 };
    return cached.token;
  } catch (error) {
    throw toError(error);
  }
};

// execute({ verb, path, body, requestId }) → { statusCode, result }.
// `requestId` is sent as PayPal-Request-Id, which makes PayPal treat a repeat
// of the same call (a retry after a timeout) as the same operation.
const client = {
  async execute({ verb = 'POST', path, body, requestId }) {
    const token = await accessToken();
    try {
      const response = await http.request({
        method: verb,
        url: path,
        data: body === undefined ? {} : body,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
          ...(requestId ? { 'PayPal-Request-Id': String(requestId) } : {}),
        },
      });
      return { statusCode: response.status, result: response.data };
    } catch (error) {
      if (error.response?.status === 401) cached = { token: null, expiresAt: 0 };
      throw toError(error);
    }
  },
};

module.exports = { client, http }; // `http` is exported so tests can fake the network
