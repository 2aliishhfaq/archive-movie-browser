import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { isAdmin } from '../api/movies.js';
import { ADMIN_SESSION_COOKIE, ADMIN_SESSION_TTL_SECONDS, createAdminSession, verifyAdminSession, adminSessionSetCookie, adminSessionClearCookie } from '../src/server/adminSessionAuth.js';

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


function response() {
  return { statusCode: 0, headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(body) { this.body = body; } };
}
const sameOriginHeaders = { host: 'reelbox.test', origin: 'https://reelbox.test', 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '198.51.100.8' };

test('admin session cookie is signed, expiring, and bound to the configured secret', () => {
  const now = 1_800_000_000_000;
  const value = createAdminSession('unit-test-secret', now);
  assert.equal(verifyAdminSession(value, 'unit-test-secret', now), true);
  assert.equal(verifyAdminSession(value, 'wrong-secret', now), false);
  assert.equal(verifyAdminSession(value, 'unit-test-secret', now + ADMIN_SESSION_TTL_SECONDS * 1000 + 1), false);
  assert.equal(verifyAdminSession(value + 'x', 'unit-test-secret', now), false);
});

test('admin session cookie has HttpOnly Secure SameSite Strict and host-only scope', () => {
  const set = adminSessionSetCookie('signed-value');
  assert.match(set, new RegExp(`^${ADMIN_SESSION_COOKIE}=`));
  assert.match(set, /Path=\//);
  assert.match(set, /HttpOnly/);
  assert.match(set, /Secure/);
  assert.match(set, /SameSite=Strict/);
  assert.match(set, new RegExp(`Max-Age=${ADMIN_SESSION_TTL_SECONDS}`));
  assert.doesNotMatch(set, /Domain=/i);
  assert.match(adminSessionClearCookie(), /Max-Age=0/);
});

test('session endpoint rejects cross-origin login attempts', async () => {
  const previous = process.env.MOVIES_ADMIN_TOKEN;
  process.env.MOVIES_ADMIN_TOKEN = 'correct-password';
  const res = response();
  try {
    await handler({ method: 'POST', headers: { ...sameOriginHeaders, origin: 'https://evil.test' }, body: { action: 'admin-session-login', password: 'correct-password' } }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(JSON.parse(res.body).authenticated, undefined);
  } finally {
    if (previous === undefined) delete process.env.MOVIES_ADMIN_TOKEN; else process.env.MOVIES_ADMIN_TOKEN = previous;
  }
});

test('session endpoint verifies password and issues an HttpOnly session cookie', async () => {
  const previous = { password: process.env.MOVIES_ADMIN_TOKEN, url: process.env.KV_REST_API_URL, redis: process.env.KV_REST_API_TOKEN, fetch: globalThis.fetch };
  process.env.MOVIES_ADMIN_TOKEN = 'correct-password';
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  globalThis.fetch = async () => Response.json([{ result: 'OK' }, { result: 1 }]);
  const res = response();
  try {
    await handler({ method: 'POST', headers: { ...sameOriginHeaders, 'content-type': 'application/json' }, body: { action: 'admin-session-login', password: 'correct-password' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).authenticated, true);
    assert.match(res.headers['Set-Cookie'], /HttpOnly/);
    assert.match(res.headers['Set-Cookie'], /Secure/);
    const cookie = res.headers['Set-Cookie'].split(';')[0].split('=').slice(1).join('=');
    assert.equal(verifyAdminSession(cookie), true);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ MOVIES_ADMIN_TOKEN: previous.password, KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.redis })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('session endpoint rejects wrong password and clears cookie on logout', async () => {
  const previous = { password: process.env.MOVIES_ADMIN_TOKEN, url: process.env.KV_REST_API_URL, redis: process.env.KV_REST_API_TOKEN, fetch: globalThis.fetch };
  process.env.MOVIES_ADMIN_TOKEN = 'correct-password';
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  globalThis.fetch = async () => Response.json([{ result: 'OK' }, { result: 1 }]);
  try {
    const denied = response();
    await handler({ method: 'POST', headers: { ...sameOriginHeaders, 'content-type': 'application/json' }, body: { action: 'admin-session-login', password: 'wrong' } }, denied);
    assert.equal(denied.statusCode, 401);
    const logout = response();
    await handler({ method: 'DELETE', headers: sameOriginHeaders, query: { adminSession: '1' } }, logout);
    assert.equal(logout.statusCode, 200);
    assert.match(logout.headers['Set-Cookie'], /Max-Age=0/);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ MOVIES_ADMIN_TOKEN: previous.password, KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.redis })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
