import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealthHandler } from '../api/health.js';

function response() {
  return {
    statusCode: 0, headers: {}, body: '',
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    end(body = '') { this.body = body; },
  };
}

test('healthy health checks are cached briefly at the shared edge', async () => {
  let databaseChecks = 0;
  let redisChecks = 0;
  let neonOptions;
  let redisOptions;
  const handler = createHealthHandler({
    env: { DATABASE_URL: 'postgres://test', KV_REST_API_URL: 'https://redis.test', KV_REST_API_TOKEN: 'secret' },
    neonClient: (_url, options) => { neonOptions = options; return async () => { databaseChecks += 1; return [{ ok: 1 }]; }; },
    fetchImpl: async (_url, options) => { redisChecks += 1; redisOptions = options; return Response.json({ result: 'PONG' }); },
  });
  const res = response();
  await handler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
  assert.deepEqual(JSON.parse(res.body).checks, { database: true, redis: true });
  assert.equal(databaseChecks, 1);
  assert.equal(redisChecks, 1);
  assert.ok(neonOptions.fetchOptions.signal instanceof AbortSignal);
  assert.ok(redisOptions.signal instanceof AbortSignal);
});

test('unhealthy or degraded health responses are never cached', async () => {
  const handler = createHealthHandler({
    env: { DATABASE_URL: 'postgres://test', KV_REST_API_URL: 'https://redis.test', KV_REST_API_TOKEN: 'secret' },
    neonClient: (_url, options) => { assert.ok(options.fetchOptions.signal instanceof AbortSignal); return async () => [{ ok: 1 }]; },
    fetchImpl: async (_url, options) => { assert.ok(options.signal instanceof AbortSignal); return new Response('unavailable', { status: 503 }); },
  });
  const res = response();
  await handler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).degraded, true);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('database failures return 503 and are never cached', async () => {
  const handler = createHealthHandler({ env: { DATABASE_URL: 'postgres://test' }, neonClient: () => async () => { throw new Error('offline'); } });
  const res = response();
  await handler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('non-GET health requests are rejected without touching services', async () => {
  let touched = false;
  const handler = createHealthHandler({ neonClient: () => { touched = true; }, fetchImpl: async () => { touched = true; } });
  const res = response();
  await handler({ method: 'POST' }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, 'GET');
  assert.equal(touched, false);
});


test('health check prefers active Upstash credentials over stale legacy KV values', async () => {
  let redisUrl;
  let authorization;
  const handler = createHealthHandler({
    env: {
      DATABASE_URL: 'postgres://test',
      UPSTASH_REDIS_REST_URL: 'https://filmio.upstash.test',
      UPSTASH_REDIS_REST_TOKEN: 'active-upstash-token',
      KV_REST_API_URL: 'https://legacy-kv.test',
      KV_REST_API_TOKEN: 'stale-kv-token',
    },
    neonClient: () => async () => [{ ok: 1 }],
    fetchImpl: async (url, options) => {
      redisUrl = url;
      authorization = options.headers.Authorization;
      return Response.json({ result: 'PONG' });
    },
  });
  const res = response();
  await handler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(redisUrl, 'https://filmio.upstash.test');
  assert.equal(authorization, 'Bearer active-upstash-token');
  assert.deepEqual(JSON.parse(res.body).checks, { database: true, redis: true });
});
