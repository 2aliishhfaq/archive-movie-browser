import test from 'node:test';
import assert from 'node:assert/strict';
import handler from './app-lock.js';

function createResponse() {
  return {
    headers: {}, statusCode: 200, body: '',
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; },
    json() { return JSON.parse(this.body); },
  };
}

function redisMock(initial = null) {
  let stored = initial;
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(String(url), 'https://redis.test/pipeline');
    const commands = JSON.parse(init.body);
    calls.push(commands);
    const results = commands.map(([command, key, value]) => {
      assert.equal(key, 'reelbox:app-lock:v1');
      if (command === 'GET') return { result: stored };
      if (command === 'SET') { stored = value; return { result: 'OK' }; }
      throw new Error('Unexpected Redis command');
    });
    return Response.json(results);
  };
  return { fetch, calls, get stored() { return stored; } };
}

test('public status endpoint reports unlocked when the persistent flag is absent', async () => {
  const originalFetch = globalThis.fetch;
  const oldUrl = process.env.KV_REST_API_URL;
  const oldToken = process.env.KV_REST_API_TOKEN;
  const redis = redisMock(null);
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'test-token';
  globalThis.fetch = redis.fetch;
  try {
    const res = createResponse();
    await handler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { locked: false });
    assert.equal(res.headers['Cache-Control'], 'no-store, max-age=0');
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = oldUrl;
    if (oldToken === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = oldToken;
  }
});

test('lock state changes require the Admin password and persist lock/unlock state', async () => {
  const originalFetch = globalThis.fetch;
  const oldUrl = process.env.KV_REST_API_URL;
  const oldToken = process.env.KV_REST_API_TOKEN;
  const oldAdmin = process.env.MOVIES_ADMIN_TOKEN;
  const redis = redisMock(null);
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'test-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-secret';
  globalThis.fetch = redis.fetch;
  try {
    const denied = createResponse();
    await handler({ method: 'POST', headers: {}, body: { action: 'lock' } }, denied);
    assert.equal(denied.statusCode, 401);
    assert.equal(redis.calls.length, 0);

    const locked = createResponse();
    await handler({ method: 'POST', headers: { authorization: 'Bearer admin-secret' }, body: { action: 'lock' } }, locked);
    assert.equal(locked.statusCode, 200);
    assert.deepEqual(locked.json(), { locked: true });
    assert.equal(redis.stored, '1');

    const status = createResponse();
    await handler({ method: 'GET', headers: {} }, status);
    assert.deepEqual(status.json(), { locked: true });

    const unlocked = createResponse();
    await handler({ method: 'POST', headers: { authorization: 'Bearer admin-secret' }, body: { action: 'unlock' } }, unlocked);
    assert.equal(unlocked.statusCode, 200);
    assert.deepEqual(unlocked.json(), { locked: false });
    assert.equal(redis.stored, '0');
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = oldUrl;
    if (oldToken === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = oldToken;
    if (oldAdmin === undefined) delete process.env.MOVIES_ADMIN_TOKEN; else process.env.MOVIES_ADMIN_TOKEN = oldAdmin;
  }
});

test('status fails closed when lock storage is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  const oldUrl = process.env.KV_REST_API_URL;
  const oldToken = process.env.KV_REST_API_TOKEN;
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'test-token';
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  try {
    const res = createResponse();
    await handler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error, 'App access verification is temporarily unavailable.');
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = oldUrl;
    if (oldToken === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = oldToken;
  }
});
