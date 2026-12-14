import test from 'node:test';
import assert from 'node:assert/strict';
import { redis } from './_redis.js';

const ENV_KEYS = ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'KV_REST_API_READ_ONLY_TOKEN'];

function withRedisEnv(t, values = {}) {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const configured = {
  KV_REST_API_URL: 'https://redis.example.test/',
  KV_REST_API_TOKEN: 'write-token',
  KV_REST_API_READ_ONLY_TOKEN: 'read-token',
};

test('sends one bounded pipeline request and returns command results', async t => {
  withRedisEnv(t, configured);
  const commands = [['GET', 'key'], ['SET', 'key', 'value']];
  let request;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url: String(url), ...options };
    return Response.json([{ result: 'stored' }, { result: 'OK' }]);
  });

  assert.deepEqual(await redis(commands), ['stored', 'OK']);
  assert.equal(request.url, 'https://redis.example.test/pipeline');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer write-token');
  assert.deepEqual(JSON.parse(request.body), commands);
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal(request.signal.aborted, false);
});

test('read-only operations require and use the read-only token', async t => {
  withRedisEnv(t, configured);
  let authorization;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    authorization = options.headers.Authorization;
    return Response.json([{ result: 1 }]);
  });

  assert.deepEqual(await redis([['GET', 'key']], { readOnly: true }), [1]);
  assert.equal(authorization, 'Bearer read-token');
});

test('does not silently use the read-write token for read-only operations', async t => {
  withRedisEnv(t, { KV_REST_API_URL: configured.KV_REST_API_URL, KV_REST_API_TOKEN: configured.KV_REST_API_TOKEN });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; return Response.json([]); });

  await assert.rejects(redis([['GET', 'key']], { readOnly: true }), /read-only connection is not configured/);
  assert.equal(calls, 0);
});

test('fails clearly when Redis connection settings are missing', async t => {
  withRedisEnv(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; return Response.json([]); });

  await assert.rejects(redis([['PING']]), /Redis connection is not configured/);
  assert.equal(calls, 0);
});

test('rejects insecure Redis endpoints before sending credentials', async t => {
  withRedisEnv(t, { ...configured, KV_REST_API_URL: 'http://redis.example.test' });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; return Response.json([]); });

  await assert.rejects(redis([['PING']]), /valid HTTPS URL/);
  assert.equal(calls, 0);
});

test('rejects invalid pipeline input before making a request', async t => {
  withRedisEnv(t, configured);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; return Response.json([]); });

  await assert.rejects(redis('GET key'), /commands must be an array/);
  assert.equal(calls, 0);
});

test('reports upstream HTTP failures without parsing their body', async t => {
  withRedisEnv(t, configured);
  t.mock.method(globalThis, 'fetch', async () => new Response('Unavailable', { status: 503 }));

  await assert.rejects(redis([['PING']]), /Redis HTTP 503/);
});

test('rejects malformed JSON and malformed pipeline shapes', async t => {
  withRedisEnv(t, configured);
  t.mock.method(globalThis, 'fetch', async () => new Response('not-json'));
  await assert.rejects(redis([['PING']]), /Redis returned invalid JSON/);

  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: 'PONG' }));
  await assert.rejects(redis([['PING']]), /invalid pipeline response/);

  t.mock.method(globalThis, 'fetch', async () => Response.json([{ result: 'PONG' }, { result: 'extra' }]));
  await assert.rejects(redis([['PING']]), /invalid pipeline response/);
});

test('reports command-level pipeline errors', async t => {
  withRedisEnv(t, configured);
  t.mock.method(globalThis, 'fetch', async () => Response.json([{ error: 'WRONGTYPE operation against a key' }]));

  await assert.rejects(redis([['GET', 'key']]), /Redis command failed: WRONGTYPE/);
});
