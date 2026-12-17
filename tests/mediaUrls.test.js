import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMediaUrls } from '../server/mediaUrls.js';
import moviesHandler from '../api/movies.js';

function responseRecorder() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(value) { this.body = value; },
  };
}

test('media URL signing endpoint is POST-only', async () => {
  const res = responseRecorder();
  await handleMediaUrls({ method: 'GET', headers: {}, query: {} }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, 'POST');
});

test('media URL signing endpoint rejects missing and foreign Origins before database access', async () => {
  for (const headers of [{}, { origin: 'https://other-site.example' }, { origin: 'not a URL' }]) {
    const res = responseRecorder();
    await handleMediaUrls({ method: 'POST', headers, body: { id: '59' } }, res);
    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.body).error, /ReelBox/);
  }
});

test('media URL signing endpoint accepts the production ReelBox origin gate', async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    delete process.env.DATABASE_URL;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const res = responseRecorder();
    await handleMediaUrls({ method: 'POST', headers: { origin: 'https://reelboxe.vercel.app' }, body: { id: '59' } }, res);
    // The app-lock store is not configured in this isolated unit test. Reaching
    // its fail-closed response proves the origin check accepted the request.
    assert.equal(res.statusCode, 503);
    assert.match(JSON.parse(res.body).error, /Unable to verify ReelBox access/);
  } finally {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalRedisUrl;
    if (originalRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalRedisToken;
  }
});

test('the existing movies endpoint dispatches the media-ticket action without requiring Admin credentials', async () => {
  const res = responseRecorder();
  await moviesHandler({
    method: 'POST',
    headers: { origin: 'https://other-site.example' },
    query: { action: 'media-urls' },
    body: { id: '59' },
  }, res);
  assert.equal(res.statusCode, 403);
  assert.match(JSON.parse(res.body).error, /ReelBox/);
});
