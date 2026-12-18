import test from 'node:test';
import assert from 'node:assert/strict';
import { isAdmin } from '../movies.js';
import { ADMIN_SESSION_COOKIE, createAdminSession } from './session-auth.js';

test('admin authorization accepts only a valid signed HttpOnly-session cookie', () => {
  const previous = process.env.MOVIES_ADMIN_TOKEN;
  process.env.MOVIES_ADMIN_TOKEN = 'admin-test-secret';
  try {
    const session = createAdminSession('admin-test-secret');
    assert.equal(isAdmin({ headers: { cookie: `${ADMIN_SESSION_COOKIE}=${session}` } }), true);
    assert.equal(isAdmin({ headers: { authorization: 'Bearer admin-test-secret' } }), false);
    assert.equal(isAdmin({ headers: { cookie: `${ADMIN_SESSION_COOKIE}=forged` } }), false);
    assert.equal(isAdmin({ headers: {} }), false);
  } finally {
    if (previous === undefined) delete process.env.MOVIES_ADMIN_TOKEN; else process.env.MOVIES_ADMIN_TOKEN = previous;
  }
});

test('admin API refuses a cross-origin mutation even with a valid session cookie', async () => {
  const handler = (await import('../movies.js')).default;
  const previous = { secret: process.env.MOVIES_ADMIN_TOKEN, url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN, fetch: globalThis.fetch };
  process.env.MOVIES_ADMIN_TOKEN = 'admin-test-secret';
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  globalThis.fetch = async () => Response.json([{ result: 'OK' }, { result: 1 }]);
  const res = { statusCode: 0, headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(body) { this.body = body; } };
  try {
    await handler({
      method: 'POST',
      headers: {
        cookie: `${ADMIN_SESSION_COOKIE}=${createAdminSession('admin-test-secret')}`,
        host: 'reelbox.test', origin: 'https://attacker.test', 'sec-fetch-site': 'cross-site',
        'x-forwarded-for': '198.51.100.99',
      },
      body: { action: 'maintenance', enabled: false }, query: {},
    }, res);
    assert.equal(res.statusCode, 403);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ MOVIES_ADMIN_TOKEN: previous.secret, KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.token })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
