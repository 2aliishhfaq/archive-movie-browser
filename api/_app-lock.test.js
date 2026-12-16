import test from 'node:test';
import assert from 'node:assert/strict';
import { getAppLockState, setAppLockState } from './_app-lock.js';

const ENV_KEYS = [
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
];

function withRedisEnv(t, values) {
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

function mockRedisPipeline(t, result = '0') {
  const previousFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    const commands = JSON.parse(options.body);
    return Response.json(commands.map(() => ({ result })));
  };
  t.after(() => { globalThis.fetch = previousFetch; });
  return requests;
}

test('app lock prefers the active Upstash credentials over stale legacy KV values', async t => {
  withRedisEnv(t, {
    UPSTASH_REDIS_REST_URL: 'https://filmio.upstash.test',
    UPSTASH_REDIS_REST_TOKEN: 'active-upstash-token',
    KV_REST_API_URL: 'https://legacy-kv.test',
    KV_REST_API_TOKEN: 'stale-kv-token',
  });
  const requests = mockRedisPipeline(t, '0');

  assert.deepEqual(await getAppLockState(), { locked: false });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://filmio.upstash.test/pipeline');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer active-upstash-token');
  assert.deepEqual(JSON.parse(requests[0].options.body), [['GET', 'reelbox:app-lock:v1']]);
});

test('app lock retains compatibility with legacy KV-only environment variables', async t => {
  withRedisEnv(t, {
    KV_REST_API_URL: 'https://legacy-kv.test',
    KV_REST_API_TOKEN: 'legacy-kv-token',
  });
  const requests = mockRedisPipeline(t, '1');

  assert.deepEqual(await getAppLockState(), { locked: true });
  assert.equal(requests[0].url, 'https://legacy-kv.test/pipeline');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer legacy-kv-token');
});

test('app lock writes use the same preferred Upstash credentials', async t => {
  withRedisEnv(t, {
    UPSTASH_REDIS_REST_URL: 'https://filmio.upstash.test',
    UPSTASH_REDIS_REST_TOKEN: 'active-upstash-token',
    KV_REST_API_URL: 'https://legacy-kv.test',
    KV_REST_API_TOKEN: 'stale-kv-token',
  });
  const requests = mockRedisPipeline(t, 'OK');

  assert.deepEqual(await setAppLockState(false), { locked: false });
  assert.equal(requests[0].url, 'https://filmio.upstash.test/pipeline');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer active-upstash-token');
  assert.deepEqual(JSON.parse(requests[0].options.body), [['SET', 'reelbox:app-lock:v1', '0']]);
});
