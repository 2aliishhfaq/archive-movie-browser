import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { mutationCacheScopes, resolveCacheScope, validateMovie } from './movies.js';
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
  assert.deepEqual(scopes.sort(), ['admin', 'catalog', 'categories', 'category:action', 'home', 'movie:42', 'search'].sort());
  assert.equal(scopes.includes('category:comedy'), false);
});

test('editing a movie without changing category leaves category index generation untouched', () => {
  const scopes = mutationCacheScopes({ movieId: 42, categories: ['Action'], categoryListChanged: false });
  assert.deepEqual(scopes.sort(), ['admin', 'catalog', 'category:action', 'home', 'movie:42', 'search'].sort());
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
      headers: { authorization: 'Bearer admin-token' },
      body: { action: 'refresh-cache', cacheScopes: ['catalog', 'home', 'category:action'] },
      query: {},
    }, response);
    const body = JSON.parse(response.body);
    assert.equal(response.statusCode, 200);
    assert.equal(body.cacheInvalidated, true);
    assert.deepEqual(body.cacheScopes, ['catalog', 'home', 'category:action']);
    assert.equal(pipelineCommands.length, 6);
    assert.deepEqual(pipelineCommands.map(command => command[0]), ['SET', 'INCR', 'SET', 'INCR', 'SET', 'INCR']);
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
  globalThis.fetch = async () => { attempts += 1; return new Response('Redis unavailable', { status: 503 }); };
  const response = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
  try {
    await handler({
      method: 'POST',
      headers: { authorization: 'Bearer admin-token' },
      body: { action: 'refresh-cache', cacheScopes: ['home'] },
      query: {},
    }, response);
    const body = JSON.parse(response.body);
    assert.equal(response.statusCode, 200);
    assert.equal(body.cacheInvalidated, false);
    assert.equal(attempts, 3);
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


test('public movie API refuses catalogue reads while the Admin app lock is enabled', async () => {
  const previous = {
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    admin: process.env.MOVIES_ADMIN_TOKEN,
    db: process.env.DATABASE_URL,
    fetch: globalThis.fetch,
  };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  delete process.env.DATABASE_URL;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://redis.test/pipeline');
    assert.deepEqual(JSON.parse(options.body), [['GET', 'reelbox:app-lock:v1']]);
    return Response.json([{ result: '1' }]);
  };
  const response = {
    statusCode: 0, headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
  try {
    await handler({ method: 'GET', headers: {}, query: { categories: '1' } }, response);
    assert.equal(response.statusCode, 423);
    assert.match(JSON.parse(response.body).error, /ReelBox is locked/);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({
      KV_REST_API_URL: previous.url,
      KV_REST_API_TOKEN: previous.token,
      MOVIES_ADMIN_TOKEN: previous.admin,
      DATABASE_URL: previous.db,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('authenticated Admin library reads remain available while the public app is locked', async () => {
  const previous = {
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    admin: process.env.MOVIES_ADMIN_TOKEN,
    db: process.env.DATABASE_URL,
    fetch: globalThis.fetch,
  };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  delete process.env.DATABASE_URL;
  globalThis.fetch = async () => {
    throw new Error('Admin library requests must not need to read public lock state');
  };
  const response = {
    statusCode: 0, headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
  try {
    await handler({
      method: 'GET',
      headers: { authorization: 'Bearer admin-token' },
      query: { admin: '1', limit: '1' },
    }, response);
    assert.equal(response.statusCode, 503);
    assert.match(JSON.parse(response.body).error, /Database is not configured/);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({
      KV_REST_API_URL: previous.url,
      KV_REST_API_TOKEN: previous.token,
      MOVIES_ADMIN_TOKEN: previous.admin,
      DATABASE_URL: previous.db,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});


test('the existing movies endpoint exposes persistent Admin app lock controls', async () => {
  const previous = {
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    admin: process.env.MOVIES_ADMIN_TOKEN,
    db: process.env.DATABASE_URL,
    fetch: globalThis.fetch,
  };
  process.env.KV_REST_API_URL = 'https://redis.test';
  process.env.KV_REST_API_TOKEN = 'redis-token';
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  delete process.env.DATABASE_URL;
  let stored = '0';
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://redis.test/pipeline');
    const commands = JSON.parse(options.body);
    return Response.json(commands.map(([command, key, value]) => {
      assert.equal(key, 'reelbox:app-lock:v1');
      if (command === 'GET') return { result: stored };
      if (command === 'SET') { stored = value; return { result: 'OK' }; }
      throw new Error('Unexpected Redis command');
    }));
  };
  const response = () => ({
    statusCode: 0, headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  });
  try {
    const denied = response();
    await handler({ method: 'POST', headers: {}, body: { action: 'app-lock', locked: true }, query: {} }, denied);
    assert.equal(denied.statusCode, 401, 'lock mutations must require an Admin token');

    const initialStatus = response();
    await handler({ method: 'GET', headers: {}, query: { appLock: '1' } }, initialStatus);
    assert.equal(initialStatus.statusCode, 200);
    assert.deepEqual(JSON.parse(initialStatus.body), { locked: false });

    const lock = response();
    await handler({
      method: 'POST', headers: { authorization: 'Bearer admin-token' },
      body: { action: 'app-lock', locked: true }, query: {},
    }, lock);
    assert.equal(lock.statusCode, 200);
    assert.deepEqual(JSON.parse(lock.body), { locked: true });
    assert.equal(stored, '1');

    const lockedStatus = response();
    await handler({ method: 'GET', headers: {}, query: { appLock: '1' } }, lockedStatus);
    assert.deepEqual(JSON.parse(lockedStatus.body), { locked: true });

    const unlock = response();
    await handler({
      method: 'POST', headers: { authorization: 'Bearer admin-token' },
      body: { action: 'app-lock', locked: false }, query: {},
    }, unlock);
    assert.equal(unlock.statusCode, 200);
    assert.deepEqual(JSON.parse(unlock.body), { locked: false });
    assert.equal(stored, '0');
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({
      KV_REST_API_URL: previous.url,
      KV_REST_API_TOKEN: previous.token,
      MOVIES_ADMIN_TOKEN: previous.admin,
      DATABASE_URL: previous.db,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});


test('catalogue cache prefers active Upstash credentials over stale legacy KV values', async () => {
  const previous = {
    kvUrl: process.env.KV_REST_API_URL,
    kvToken: process.env.KV_REST_API_TOKEN,
    upstashUrl: process.env.UPSTASH_REDIS_REST_URL,
    upstashToken: process.env.UPSTASH_REDIS_REST_TOKEN,
    db: process.env.DATABASE_URL,
    admin: process.env.MOVIES_ADMIN_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.KV_REST_API_URL = 'https://legacy-kv.test';
  process.env.KV_REST_API_TOKEN = 'stale-kv-token';
  process.env.UPSTASH_REDIS_REST_URL = 'https://filmio.upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'active-upstash-token';
  delete process.env.DATABASE_URL;
  process.env.MOVIES_ADMIN_TOKEN = 'admin-token';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), authorization: options.headers.Authorization });
    const commands = JSON.parse(options.body);
    return Response.json(commands.map(command => ({ result: command[0] === 'SET' ? 'OK' : 7 })));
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
      headers: { authorization: 'Bearer admin-token' },
      body: { action: 'refresh-cache', cacheScopes: ['home'] },
      query: {},
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(response.body).cacheInvalidated, true);
    assert.ok(requests.length > 0);
    assert.ok(requests.every(request => request.url === 'https://filmio.upstash.test/pipeline'));
    assert.ok(requests.every(request => request.authorization === 'Bearer active-upstash-token'));
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({
      KV_REST_API_URL: previous.kvUrl,
      KV_REST_API_TOKEN: previous.kvToken,
      UPSTASH_REDIS_REST_URL: previous.upstashUrl,
      UPSTASH_REDIS_REST_TOKEN: previous.upstashToken,
      DATABASE_URL: previous.db,
      MOVIES_ADMIN_TOKEN: previous.admin,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});


test('public global catalogue revision is readable through the cache-version API', async () => {
  const previous = {
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
    legacyUrl: process.env.KV_REST_API_URL,
    legacyToken: process.env.KV_REST_API_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  let commands;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://redis.test/pipeline');
    commands = JSON.parse(options.body);
    return Response.json(commands.map(command => ({
      result: command[1] === 'reelbox:app-lock:v1' ? '0' : '12345'
    })));
  };
  const response = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body; },
  };
  try {
    await handler({
      method: 'GET',
      headers: {},
      query: { cacheVersion: '1', scope: 'catalog' },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body), { version: '12345', cacheable: true });
    assert.equal(response.headers['X-Movies-Cache-Version'], '12345');
    assert.deepEqual(commands, [['GET', 'movies:cache-version:catalog']]);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of Object.entries({
      UPSTASH_REDIS_REST_URL: previous.url,
      UPSTASH_REDIS_REST_TOKEN: previous.token,
      KV_REST_API_URL: previous.legacyUrl,
      KV_REST_API_TOKEN: previous.legacyToken,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
