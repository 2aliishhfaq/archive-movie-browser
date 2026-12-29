import { createAdminSession, ADMIN_SESSION_COOKIE } from '../src/server/adminSessionAuth.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { mutationCacheScopes, resolveCacheScope, validateMovie } from '../api/movies.js';
import { catalogScope } from '../cloudflare/archive-movie-proxy.js';

test('public catalogue requests use independent cache generations by view', () => {
  assert.equal(resolveCacheScope({ limit: '24', offset: '0' }), 'home');
  assert.equal(resolveCacheScope({ categories: '1' }), 'categories');
  assert.equal(resolveCacheScope({ category: 'Action' }), 'category:action');
  assert.equal(resolveCacheScope({ category: '  SCI-FI  ' }), 'category:sci-fi');
  const categoryUrl = new URL('https://worker.test/catalog?category=Drama+%26+Romance');
  assert.equal(resolveCacheScope({ category: 'Drama & Romance' }), catalogScope(categoryUrl), 'Vercel and Worker must derive the same cache scope');
  assert.equal(resolveCacheScope({ q: 'fast', category: 'Action' }), 'search');
  assert.equal(resolveCacheScope({ id: '18' }), 'movie:18');
  assert.equal(resolveCacheScope({ admin: '1' }), 'admin');
});

test('adding a movie refreshes home, search, admin, its category and its own detail only', () => {
  const scopes = mutationCacheScopes({ movieId: 42, categories: ['Action'], categoryListChanged: true });
  assert.deepEqual(scopes.sort(), ['admin', 'categories', 'category:action', 'home', 'movie:42', 'search'].sort());
  assert.equal(scopes.includes('category:comedy'), false);
});

test('editing a movie without changing category leaves category index generation untouched', () => {
  const scopes = mutationCacheScopes({ movieId: 42, categories: ['Action'], categoryListChanged: false });
  assert.deepEqual(scopes.sort(), ['admin', 'category:action', 'home', 'movie:42', 'search'].sort());
  assert.equal(scopes.includes('categories'), false);
});

test('moving a movie refreshes only its old and new category generations', () => {
  const scopes = mutationCacheScopes({ movieId: 42, categories: ['Action', 'Comedy'], categoryListChanged: true });
  assert.equal(scopes.includes('category:action'), true);
  assert.equal(scopes.includes('category:comedy'), true);
  assert.equal(scopes.includes('category:horror'), false);
});

test('bulk imports invalidate each imported movie and category once', () => {
  const scopes = mutationCacheScopes({ movieIds: [42, 43, 42], categories: ['Action', 'Comedy', 'Action'], categoryListChanged: true });
  assert.equal(scopes.filter(scope => scope === 'movie:42').length, 1);
  assert.equal(scopes.filter(scope => scope === 'movie:43').length, 1);
  assert.equal(scopes.filter(scope => scope === 'category:action').length, 1);
  assert.equal(scopes.filter(scope => scope === 'category:comedy').length, 1);
});

test('uncategorized movies invalidate the uncategorized shelf generation', () => {
  const scopes = mutationCacheScopes({ movieId: 44, categories: [null], categoryListChanged: true });
  assert.equal(scopes.includes('category:uncategorized'), true);
});

test('admin can retry cache invalidation without requiring a Neon connection', async () => {
  const previous = {
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    db: process.env.DATABASE_URL,
    admin: process.env.MOVIES_ADMIN_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  delete process.env.DATABASE_URL;
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  let pipelineCommands;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://redis.test/pipeline');
    pipelineCommands = JSON.parse(options.body);
    return Response.json(pipelineCommands.map(command => ({ result: command[0] === 'SET' ? 'OK' : 7 })));
  };
  const response = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
  try {
    await handler({
      method: 'POST',
      headers: { cookie: `${ADMIN_SESSION_COOKIE}=${createAdminSession('admin-token')}`, host: 'reelbox.test', origin: 'https://reelbox.test', 'sec-fetch-site': 'same-origin' },
      body: { action: 'refresh-cache', cacheScopes: ['home', 'category:action'] },
      query: {},
    }, response);
    const body = JSON.parse(response.body);
    assert.equal(response.statusCode, 200);
    assert.equal(body.cacheInvalidated, true);
    assert.deepEqual(body.cacheScopes, ['home', 'category:action']);
    assert.equal(pipelineCommands.length, 4);
    assert.deepEqual(pipelineCommands.map(command => command[0]), ['SET', 'INCR', 'SET', 'INCR']);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.token, DATABASE_URL: previous.db, MOVIES_ADMIN_TOKEN: previous.admin })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('admin cache retry reports a pending refresh instead of hiding Redis failure', async () => {
  const previous = {
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    db: process.env.DATABASE_URL,
    admin: process.env.MOVIES_ADMIN_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  delete process.env.DATABASE_URL;
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) return Response.json([{ result: 'OK' }, { result: 1 }]); // limiter succeeds
    return new Response('Redis unavailable', { status: 503 });
  };
  const response = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
  try {
    await handler({
      method: 'POST',
      headers: { cookie: `${ADMIN_SESSION_COOKIE}=${createAdminSession('admin-token')}`, host: 'reelbox.test', origin: 'https://reelbox.test', 'sec-fetch-site': 'same-origin' },
      body: { action: 'refresh-cache', cacheScopes: ['home'] },
      query: {},
    }, response);
    const body = JSON.parse(response.body);
    assert.equal(response.statusCode, 200);
    assert.equal(body.cacheInvalidated, false);
    assert.equal(attempts, 4);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.token, DATABASE_URL: previous.db, MOVIES_ADMIN_TOKEN: previous.admin })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});


test('validates multiple Archive.org episode links and mirrors the first legacy link', () => {
  const result = validateMovie({
    movie_name: 'Series',
    category: 'Drama',
    movie_link: 'https://archive.org/download/show/episode-1.mp4',
    movie_links: [
      { title: 'Episode 1', url: 'https://archive.org/download/show/episode-1.mp4' },
      { title: 'Episode 2', url: 'https://archive.org/download/show/episode-2.mp4' },
    ],
  });
  assert.deepEqual(result.movie_links.map(item => item.title), ['Episode 1', 'Episode 2']);
  assert.equal(result.movie_link, result.movie_links[0].url);
});

test('keeps the old single movie_link API contract working', () => {
  const result = validateMovie({
    movie_name: 'Single film',
    movie_link: 'https://archive.org/download/show/movie.mp4',
  });
  assert.equal(result.movie_links.length, 1);
  assert.equal(result.movie_links[0].url, result.movie_link);
});

test('rejects a malformed episode URL in an otherwise valid movie payload', () => {
  const result = validateMovie({
    movie_name: 'Series',
    movie_links: [
      { title: 'Episode 1', url: 'https://archive.org/download/show/episode-1.mp4' },
      { title: 'Episode 2', url: 'https://example.com/episode-2.mp4' },
    ],
  });
  assert.match(result, /valid HTTPS Internet Archive URL/);
});


function createApiResponse() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
}

function mockRedisFetch() {
  const store = new Map();
  return async (url, options) => {
    assert.equal(String(url), 'https://redis.test/pipeline');
    const commands = JSON.parse(options.body);
    const entries = commands.map(([command, key, value, ...args]) => {
      if (command === 'SET') {
        if (args.includes('NX') && store.has(key)) return { result: null };
        store.set(key, value);
        return { result: 'OK' };
      }
      if (command === 'INCR') {
        const next = Number(store.get(key) || 0) + 1;
        store.set(key, String(next));
        return { result: next };
      }
      if (command === 'GET') return { result: store.get(key) || null };
      return { result: 'OK' };
    });
    return Response.json(entries);
  };
}

test('admin API throttles failed authorization attempts at 10 per IP per minute', async () => {
  const previous = { url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN, admin: process.env.MOVIES_ADMIN_TOKEN, fetch: globalThis.fetch };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  globalThis.fetch = mockRedisFetch();
  try {
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = createApiResponse();
      await handler({ method: 'POST', headers: { 'x-forwarded-for': '198.51.100.10' }, body: { action: 'maintenance', enabled: false }, query: {} }, res);
      assert.equal(res.statusCode, 401);
    }
    const blocked = createApiResponse();
    await handler({ method: 'POST', headers: { 'x-forwarded-for': '198.51.100.10' }, body: { action: 'maintenance', enabled: false }, query: {} }, blocked);
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers['Retry-After'], '60');
    assert.equal(blocked.headers['X-RateLimit-Limit'], '10');
    const otherIp = createApiResponse();
    await handler({ method: 'POST', headers: { 'x-forwarded-for': '198.51.100.11' }, body: { action: 'maintenance', enabled: false }, query: {} }, otherIp);
    assert.equal(otherIp.statusCode, 401);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({
      KV_REST_API_URL: previous.url,
      KV_REST_API_TOKEN: previous.token,
      UPSTASH_REDIS_REST_URL: previous.upstashUrl,
      UPSTASH_REDIS_REST_TOKEN: previous.upstashToken,
      MOVIES_ADMIN_TOKEN: previous.admin
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('authenticated admin actions have a separate 60 request per minute allowance', async () => {
  const previous = { url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN, admin: process.env.MOVIES_ADMIN_TOKEN, fetch: globalThis.fetch };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  globalThis.fetch = mockRedisFetch();
  try {
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const res = createApiResponse();
      await handler({ method: 'POST', headers: { cookie: `${ADMIN_SESSION_COOKIE}=${createAdminSession('admin-token')}`, host: 'reelbox.test', origin: 'https://reelbox.test', 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '198.51.100.20' }, body: { action: 'maintenance', enabled: false }, query: {} }, res);
      assert.equal(res.statusCode, 200);
    }
    const blocked = createApiResponse();
    await handler({ method: 'POST', headers: { cookie: `${ADMIN_SESSION_COOKIE}=${createAdminSession('admin-token')}`, host: 'reelbox.test', origin: 'https://reelbox.test', 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '198.51.100.20' }, body: { action: 'maintenance', enabled: false }, query: {} }, blocked);
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers['X-RateLimit-Limit'], '60');
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.token, MOVIES_ADMIN_TOKEN: previous.admin })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('admin API fails closed when Redis rate protection is unavailable', async () => {
  const previous = {
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    upstashUrl: process.env.UPSTASH_REDIS_REST_URL,
    upstashToken: process.env.UPSTASH_REDIS_REST_TOKEN,
    admin: process.env.MOVIES_ADMIN_TOKEN
  };
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  try {
    const res = createApiResponse();
    await handler({ method: 'POST', headers: { cookie: `${ADMIN_SESSION_COOKIE}=${createAdminSession('admin-token')}`, host: 'reelbox.test', origin: 'https://reelbox.test', 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '198.51.100.30' }, body: { action: 'maintenance', enabled: false }, query: {} }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['X-RateLimit-Status'], 'unavailable');
    assert.equal(res.headers['Retry-After'], '30');
  } finally {
    for (const [key, value] of Object.entries({ KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.token, MOVIES_ADMIN_TOKEN: previous.admin })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});


test('preview and production admin rate limits are isolated', async () => {
  const previous = { url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN, admin: process.env.MOVIES_ADMIN_TOKEN, env: process.env.VERCEL_ENV, fetch: globalThis.fetch };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  globalThis.fetch = mockRedisFetch();
  try {
    process.env.VERCEL_ENV = 'preview';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = createApiResponse();
      await handler({ method: 'POST', headers: { 'x-forwarded-for': '198.51.100.40' }, body: { action: 'maintenance', enabled: false }, query: {} }, res);
      assert.equal(res.statusCode, 401);
    }
    process.env.VERCEL_ENV = 'production';
    const production = createApiResponse();
    await handler({ method: 'POST', headers: { 'x-forwarded-for': '198.51.100.40' }, body: { action: 'maintenance', enabled: false }, query: {} }, production);
    assert.equal(production.statusCode, 401, 'preview attempts must not exhaust the production allowance');
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({ KV_REST_API_URL: previous.url, KV_REST_API_TOKEN: previous.token, MOVIES_ADMIN_TOKEN: previous.admin, VERCEL_ENV: previous.env })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
