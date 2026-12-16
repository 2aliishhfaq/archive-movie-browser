import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { appLockCacheKey, appLockStaleCacheKey, catalogCacheKeys, catalogLastGoodCacheKey, catalogResilientCacheKey, catalogScope, catalogVersionCacheKeys, isPublishedCatalogPayload, readAppLockStatus, readCatalogCacheVersion, resolveCachedCatalogVersion } from './archive-movie-proxy.js';

test('last-known app lock state survives Redis/Vercel outages while preserving locked state', async () => {
  const originalFetch = globalThis.fetch;
  const cache = createCache();
  const staleKey = appLockStaleCacheKey('https://worker.test/catalog');
  try {
    await cache.put(staleKey, Response.json({ locked: true }, { headers: { 'Cache-Control': 'public, max-age=86400' } }));
    globalThis.fetch = async () => { throw new Error('Redis/Vercel unavailable'); };
    assert.deepEqual(await readAppLockStatus('https://worker.test/catalog', cache), { locked: true, stale: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test('catalogue cache keys are versioned so mutations cannot reuse previous catalogue entries', () => {
  const [oldFresh, oldStale] = catalogCacheKeys('https://worker.test/catalog?limit=24&offset=0', '12');
  const [newFresh, newStale] = catalogCacheKeys('https://worker.test/catalog?limit=24&offset=0', '13');
  assert.notEqual(oldFresh.url, newFresh.url);
  assert.notEqual(oldStale.url, newStale.url);
  assert.ok(new URL(newFresh.url).pathname.includes('/__edge_cache/v8/catalog/home/13/fresh'));
  assert.ok(new URL(newStale.url).pathname.includes('/__edge_cache/v8/catalog/home/13/stale'));
  assert.ok(new URL(newFresh.url).pathname.includes('/__edge_cache/v8/catalog/home/13/fresh'));
});

test('catalogue cache version reader accepts only a cacheable numeric Redis version', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.match(String(url), /cacheVersion=1/);
      assert.equal(new Headers(init.headers).get('Cache-Control'), 'no-cache');
      return Response.json({ version: '42', cacheable: true });
    };
    assert.equal(await readCatalogCacheVersion(), '42');

    globalThis.fetch = async url => {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('scope'), 'category');
      assert.equal(parsed.searchParams.get('category'), 'Action');
      return Response.json({ version: '43', cacheable: true });
    };
    assert.equal(await readCatalogCacheVersion('category:action', 'https://worker.test/catalog?category=Action'), '43');

    globalThis.fetch = async () => Response.json({ version: null, cacheable: false });
    assert.equal(await readCatalogCacheVersion(), null);

    globalThis.fetch = async () => new Response('unavailable', { status: 503 });
    assert.equal(await readCatalogCacheVersion(), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('only valid numeric-ID Admin database records pass the Worker catalogue gate', () => {
  const published = { id: '42', movie_name: 'Approved movie', movie_link: 'https://archive.org/download/item/movie.mp4' };
  assert.equal(isPublishedCatalogPayload({ movies: [published], total: 1 }), true);
  assert.equal(isPublishedCatalogPayload({ shelves: [{ category: 'Action', movies: [published] }] }), true);
  assert.equal(isPublishedCatalogPayload({ categories: ['Action', 'Drama'] }), true);
  assert.equal(isPublishedCatalogPayload({ movie: published }), true);
  assert.equal(isPublishedCatalogPayload({ movie: null }), true);

  const unapproved = { ...published, id: 'archive-public' };
  assert.equal(isPublishedCatalogPayload({ movies: [unapproved], total: 1 }), false);
  assert.equal(isPublishedCatalogPayload({ shelves: [{ category: 'Action', movies: [unapproved] }] }), false);
  assert.equal(isPublishedCatalogPayload({ movie: unapproved }), false);
  assert.equal(isPublishedCatalogPayload({ movies: [{ ...published, movie_link: 'javascript:alert(1)' }] }), false);
});


function createCache() {
  const entries = new Map();
  return {
    entries,
    async match(key) {
      const response = entries.get(key.url);
      return response ? response.clone() : undefined;
    },
    async put(key, response) {
      entries.set(key.url, response.clone());
    }
  };
}

test('home, search, category and category-index outages never use Archive.org or legacy catalogue caches', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  const waits = [];
  const requestUrls = [
    'https://worker.test/catalog?limit=24&offset=0',
    'https://worker.test/catalog?q=matrix&limit=24',
    'https://worker.test/catalog?category=Action%20Movie&limit=24',
    'https://worker.test/catalog?categories=1'
  ];
  for (const requestUrl of requestUrls) {
    const request = new URL(requestUrl);
    const scope = encodeURIComponent(catalogScope(request));
    const legacyKeys = [
      new Request(new URL('/__edge_cache/v7/catalog/' + scope + '/42/fresh' + request.search, request.origin)),
      new Request(new URL('/__edge_cache/v7/catalog/' + scope + '/42/stale' + request.search, request.origin)),
      new Request(new URL('/__edge_cache/v7/catalog/' + scope + '/42/fallback' + request.search, request.origin)),
      new Request(new URL('/__edge_cache/v7/catalog/' + scope + '/last-good' + request.search, request.origin))
    ];
    for (const key of legacyKeys) {
      await cache.put(key, Response.json({
        movies: [{
          id: 'archive-wrong',
          movie_name: 'public Archive result',
          category: 'Archive.org',
          movie_link: 'https://archive.org/details/public'
        }],
        total: 1,
        source: 'archive.org'
      }));
    }
  }
  globalThis.caches = { default: cache };
  let archiveCalls = 0;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.pathname === '/api/movies' && url.searchParams.get('appLock') === '1') return Response.json({ locked: false });
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('cacheVersion') === '1') {
      return Response.json({ version: '42', cacheable: true });
    }
    if (url.hostname === 'reelboxe.vercel.app') return new Response('temporary database outage', { status: 503 });
    archiveCalls += 1;
    throw new Error('The catalogue must never query the public Archive.org search service');
  };

  try {
    const ctx = { waitUntil(promise) { waits.push(promise); } };
    for (const requestUrl of requestUrls) {
      const response = await (await import('./archive-movie-proxy.js')).default.fetch(new Request(requestUrl), {}, ctx);
      const payload = await response.json();
      assert.equal(response.status, 503, requestUrl);
      assert.equal(payload.source, 'unavailable', requestUrl);
      assert.deepEqual(payload.movies, [], requestUrl);
      assert.equal(response.headers.get('X-Data-Source'), null);
    }
    assert.equal(archiveCalls, 0);
    await Promise.all(waits);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('rejects an Archive.org public search payload returned by the catalogue origin', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  globalThis.caches = { default: cache };
  const waits = [];
  let archiveCalls = 0;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.pathname === '/api/movies' && url.searchParams.get('appLock') === '1') return Response.json({ locked: false });
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('cacheVersion') === '1') {
      return Response.json({ version: '77', cacheable: true });
    }
    if (url.hostname === 'reelboxe.vercel.app') {
      return Response.json({
        movies: [{
          id: 'archive-leak',
          movie_name: 'Unpublished public result',
          movie_link: 'https://archive.org/details/unpublished'
        }],
        total: 1
      });
    }
    archiveCalls += 1;
    throw new Error('No catalogue request should reach Archive.org');
  };
  try {
    const response = await (await import('./archive-movie-proxy.js')).default.fetch(
      new Request('https://worker.test/catalog?limit=24'), {}, { waitUntil(promise) { waits.push(promise); } }
    );
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.deepEqual(payload.movies, []);
    assert.equal(archiveCalls, 0);
    await Promise.all(waits);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('catalogue version pointer uses a 1-second fresh key and bounded 24-hour outage key', async () => {
  const [fresh, stale] = catalogVersionCacheKeys('https://worker.test/catalog?limit=24');
  assert.ok(new URL(fresh.url).pathname.includes('/__edge_cache/v8/catalog-version/home/fresh'));
  assert.ok(new URL(stale.url).pathname.includes('/__edge_cache/v8/catalog-version/home/stale'));
  assert.notEqual(fresh.url, stale.url);

  const originalFetch = globalThis.fetch;
  const cache = createCache();
  const waits = [];
  try {
    let originCalls = 0;
    globalThis.fetch = async () => {
      originCalls += 1;
      return Response.json({ version: '42', cacheable: true });
    };
    const ctx = { waitUntil(promise) { waits.push(promise); } };
    assert.equal(await resolveCachedCatalogVersion('https://worker.test/catalog', cache, ctx), '42');
    await Promise.all(waits);
    assert.equal(originCalls, 1);
    assert.equal((await cache.match(fresh)).headers.get('Cache-Control'), 'public, max-age=1');
    assert.equal((await cache.match(stale)).headers.get('Cache-Control'), 'public, max-age=86400');

    assert.equal(await resolveCachedCatalogVersion('https://worker.test/catalog', cache, ctx), '42');
    assert.equal(originCalls, 1, 'fresh pointer hit should avoid another Vercel/Redis version check');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('active-client catalogue version endpoint returns the global Admin revision and shares its short pointer', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  globalThis.caches = { default: cache };
  const waits = [];
  let revision = '120';
  let versionCalls = 0;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.pathname === '/api/movies' && url.searchParams.get('appLock') === '1') {
      return Response.json({ locked: false });
    }
    if (url.hostname === 'reelboxe.vercel.app' && url.pathname === '/api/movies' && url.searchParams.get('cacheVersion') === '1') {
      assert.equal(url.searchParams.get('scope'), 'catalog');
      versionCalls += 1;
      return Response.json({ version: revision, cacheable: true });
    }
    throw new Error('Unexpected origin request: ' + url);
  };

  try {
    const requestUrl = 'https://worker.test/catalog/version';
    const ctx = { waitUntil(promise) { waits.push(promise); } };
    const first = await worker.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { version: '120', cacheable: true });
    await Promise.all(waits.splice(0));

    const [fresh, stale] = catalogVersionCacheKeys(requestUrl, 'catalog');
    assert.equal((await cache.match(fresh)).headers.get('Cache-Control'), 'public, max-age=1');
    assert.equal((await cache.match(stale)).headers.get('Cache-Control'), 'public, max-age=86400');

    const second = await worker.fetch(new Request(requestUrl), {}, ctx);
    assert.deepEqual(await second.json(), { version: '120', cacheable: true });
    assert.equal(versionCalls, 1, 'repeated active-client checks reuse the short edge pointer');

    cache.entries.delete(fresh.url); // Simulate the one-second pointer expiring after an Admin publish.
    revision = '121';
    const afterPublish = await worker.fetch(new Request(requestUrl), {}, ctx);
    assert.deepEqual(await afterPublish.json(), { version: '121', cacheable: true });
    assert.equal(versionCalls, 2);
    await Promise.all(waits);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});


test('home, search and category edge caches all use the same global Admin revision', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  const waits = [];
  const requestedScopes = [];
  globalThis.caches = { default: cache };
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('appLock') === '1') {
      return Response.json({ locked: false });
    }
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('cacheVersion') === '1') {
      requestedScopes.push(url.searchParams.get('scope'));
      return Response.json({ version: '900', cacheable: true });
    }
    if (url.hostname === 'reelboxe.vercel.app') {
      return Response.json({
        movies: [{ id: '59', movie_name: 'Admin published movie', movie_link: 'https://archive.org/download/item/movie.mp4' }],
        total: 1
      });
    }
    throw new Error('Unexpected origin request: ' + url);
  };
  try {
    const ctx = { waitUntil(promise) { waits.push(promise); } };
    const urls = [
      'https://worker.test/catalog?limit=24',
      'https://worker.test/catalog?q=wick',
      'https://worker.test/catalog?category=Action&limit=24'
    ];
    for (const url of urls) {
      const response = await worker.fetch(new Request(url), {}, ctx);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('X-Movies-Cache-Version'), '900');
      await response.json();
    }
    await Promise.all(waits);
    assert.deepEqual(requestedScopes, ['catalog'], 'all views reuse one global revision pointer');
    assert.ok(cache.entries.has(catalogCacheKeys(urls[0], '900', 'home')[0].url));
    assert.ok(cache.entries.has(catalogCacheKeys(urls[1], '900', 'search')[0].url));
    assert.ok(cache.entries.has(catalogCacheKeys(urls[2], '900', 'category:action')[0].url));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('catalogue version pointer falls back to its stale edge copy during Redis/version API outages', async () => {
  const [, stale] = catalogVersionCacheKeys('https://worker.test/catalog');
  const cache = createCache();
  await cache.put(stale, new Response('51'));
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('unavailable', { status: 503 });
    assert.equal(await resolveCachedCatalogVersion('https://worker.test/catalog', cache, {}), '51');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('category, search, home and movie catalogue generations are isolated', () => {
  const action = catalogScope(new URL('https://worker.test/catalog?category=Action&limit=24'));
  const comedy = catalogScope(new URL('https://worker.test/catalog?category=Comedy&limit=24'));
  const search = catalogScope(new URL('https://worker.test/catalog?q=fast&limit=24'));
  const home = catalogScope(new URL('https://worker.test/catalog?limit=24'));
  const movie = catalogScope(new URL('https://worker.test/catalog?id=42'));
  assert.equal(action, 'category:action');
  assert.equal(comedy, 'category:comedy');
  assert.notEqual(action, comedy);
  assert.equal(search, 'search');
  assert.equal(home, 'home');
  assert.equal(movie, 'movie:42');
  const [actionFresh] = catalogCacheKeys('https://worker.test/catalog?category=Action', '7', action);
  const [comedyFresh] = catalogCacheKeys('https://worker.test/catalog?category=Comedy', '7', comedy);
  assert.notEqual(actionFresh.url, comedyFresh.url);
});

test('last-good catalogue snapshot has a stable per-view key across generations', () => {
  const oldKey = catalogLastGoodCacheKey('https://worker.test/catalog?category=Action&limit=24', 'category:action');
  const newKey = catalogLastGoodCacheKey('https://worker.test/catalog?category=Action&limit=24', 'category:action');
  const otherCategory = catalogLastGoodCacheKey('https://worker.test/catalog?category=Comedy&limit=24', 'category:comedy');
  assert.equal(oldKey.url, newKey.url);
  assert.notEqual(oldKey.url, otherCategory.url);
  assert.match(oldKey.url, /last-good\?category=Action/);
});

test('Redis quota outage still uses a short edge cache and long-lived last-good Admin catalogue', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  globalThis.caches = { default: cache };
  const requestUrl = 'https://worker.test/catalog?grouped=1&shelfLimit=8&catalogShape=5';
  const freshKey = catalogResilientCacheKey(requestUrl, 'home');
  const lastGoodKey = catalogLastGoodCacheKey(requestUrl, 'home');
  const waits = [];
  let originCalls = 0;
  let originFails = false;

  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('appLock') === '1') return Response.json({ locked: false });
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('cacheVersion') === '1') {
      return Response.json({ version: null, cacheable: false });
    }
    if (url.hostname === 'reelboxe.vercel.app') {
      originCalls += 1;
      if (originFails) return new Response('Vercel/Neon temporarily unavailable', { status: 503 });
      return Response.json({
        shelves: [{ category: 'Action Movie', total: 1, movies: [{
          id: '59', movie_name: 'Admin published movie',
          movie_link: 'https://archive.org/download/item/movie.mp4'
        }]}],
        categories: ['Action Movie']
      });
    }
    throw new Error('Unexpected external request');
  };

  try {
    const ctx = { waitUntil(promise) { waits.push(promise); } };
    const first = await worker.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('X-Cache'), 'EDGE-RESILIENT-MISS');
    await Promise.all(waits.splice(0));
    assert.ok(await cache.match(freshKey));
    assert.equal((await cache.match(lastGoodKey)).headers.get('Cache-Control'), 'public, max-age=2592000');

    const second = await worker.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('X-Cache'), 'EDGE-RESILIENT-HIT');
    assert.equal(originCalls, 1, 'short edge cache must shield the origin while Redis cache generations are unavailable');

    cache.entries.delete(freshKey.url);
    originFails = true;
    const outage = await worker.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(outage.status, 200);
    assert.equal(outage.headers.get('X-Cache'), 'EDGE-LAST-GOOD');
    assert.equal((await outage.json()).shelves[0].movies[0].id, '59');
    assert.equal(originCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('a failed origin refresh keeps the previous good catalogue visible until the new version warms', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  globalThis.caches = { default: cache };
  let version = '100';
  let originFails = false;
  let originCalls = 0;
  const waits = [];
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname !== 'reelboxe.vercel.app') return originalFetch(input);
    if (url.pathname === '/api/movies' && url.searchParams.get('appLock') === '1') return Response.json({ locked: false });
    if (url.searchParams.get('cacheVersion') === '1') return Response.json({ version, cacheable: true });
    originCalls += 1;
    if (originFails) return new Response('temporary database outage', { status: 503 });
    return Response.json({ movies: [{ id: version, movie_name: 'Snapshot ' + version, movie_link: 'https://archive.org/details/test' }], total: 1 });
  };
  const ctx = { waitUntil(promise) { waits.push(promise); } };
  const requestUrl = 'https://worker.test/catalog?category=Action&limit=24';
  try {
    const first = await (await import('./archive-movie-proxy.js')).default.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('X-Cache'), 'EDGE-MISS');
    await Promise.all(waits.splice(0));
    assert.equal((await first.json()).movies[0].id, '100');

    const [freshCatalog, staleCatalog] = catalogCacheKeys(requestUrl, '100', 'category:action');
    const lastGoodCatalog = catalogLastGoodCacheKey(requestUrl, 'category:action');
    assert.equal((await cache.match(freshCatalog)).headers.get('Cache-Control'), 'public, max-age=86400');
    assert.equal((await cache.match(staleCatalog)).headers.get('Cache-Control'), 'public, max-age=604800');
    assert.equal((await cache.match(lastGoodCatalog)).headers.get('Cache-Control'), 'public, max-age=2592000');

    const [freshPointer] = catalogVersionCacheKeys(requestUrl, 'catalog');
    cache.entries.delete(freshPointer.url); // simulate the 15-second pointer expiry
    version = '101';
    originFails = true;
    const duringOutage = await (await import('./archive-movie-proxy.js')).default.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(duringOutage.status, 200);
    assert.equal(duringOutage.headers.get('X-Cache'), 'EDGE-LAST-GOOD');
    assert.equal((await duringOutage.json()).movies[0].id, '100');

    originFails = false;
    const warmed = await (await import('./archive-movie-proxy.js')).default.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(warmed.headers.get('X-Cache'), 'EDGE-MISS');
    assert.equal((await warmed.json()).movies[0].id, '101');
    await Promise.all(waits.splice(0));
    const hit = await (await import('./archive-movie-proxy.js')).default.fetch(new Request(requestUrl), {}, ctx);
    assert.equal(hit.headers.get('X-Cache'), 'EDGE-HIT');
    assert.equal((await hit.json()).movies[0].id, '101');
    assert.equal(originCalls, 3);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});


test('Cloudflare lock status has a dedicated short-lived cache key', async () => {
  const key = appLockCacheKey('https://worker.test/catalog?q=test');
  assert.equal(new URL(key.url).pathname, '/__edge_cache/v8/app-lock/status');

  const originalFetch = globalThis.fetch;
  const cache = createCache();
  let reads = 0;
  try {
    globalThis.fetch = async url => {
      assert.equal(String(url), 'https://reelboxe.vercel.app/api/movies?appLock=1');
      reads += 1;
      return Response.json({ locked: false });
    };
    assert.deepEqual(await readAppLockStatus('https://worker.test/catalog', cache), { locked: false });
    assert.equal((await cache.match(key)).headers.get('Cache-Control'), 'public, max-age=1');
    assert.deepEqual(await readAppLockStatus('https://worker.test/stream', cache), { locked: false });
    assert.equal(reads, 1, 'edge lock status should avoid an origin round trip for one second');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('a synchronous edge-cache write failure never blocks a fresh published catalogue response', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  let originCalls = 0;
  const cache = {
    async match() { return undefined; },
    put() { throw new Error('Cache API write unavailable'); }
  };
  globalThis.caches = { default: cache };
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('appLock') === '1') {
      return Response.json({ locked: false });
    }
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('cacheVersion') === '1') {
      return Response.json({ version: '88', cacheable: true });
    }
    if (url.hostname === 'reelboxe.vercel.app') {
      originCalls += 1;
      return Response.json({
        movies: [{
          id: '59',
          movie_name: 'Admin published movie',
          movie_link: 'https://archive.org/download/item/movie.mp4'
        }],
        total: 1
      });
    }
    throw new Error('Unexpected origin request: ' + url);
  };
  try {
    const response = await worker.fetch(
      new Request('https://worker.test/catalog?limit=24&offset=0'),
      {},
      { waitUntil() {} }
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Cache'), 'EDGE-MISS');
    assert.equal((await response.json()).movies[0].id, '59');
    assert.equal(originCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});


test('catalogue responses remain readable when Cache.put consumes its input stream', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const entries = new Map();
  const cache = {
    async match(key) {
      const response = entries.get(key.url);
      return response ? response.clone() : undefined;
    },
    async put(key, response) {
      // Cache API consumes the Response body supplied to put().
      const body = await response.arrayBuffer();
      entries.set(key.url, new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      }));
    }
  };
  globalThis.caches = { default: cache };
  let versionAvailable = true;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('appLock') === '1') {
      return Response.json({ locked: false });
    }
    if (url.hostname === 'reelboxe.vercel.app' && url.searchParams.get('cacheVersion') === '1') {
      return Response.json(versionAvailable
        ? { version: '101', cacheable: true }
        : { version: null, cacheable: false });
    }
    if (url.hostname === 'reelboxe.vercel.app') {
      return Response.json({
        movies: [{ id: '59', movie_name: 'Admin published movie', movie_link: 'https://archive.org/download/item/movie.mp4' }],
        total: 1
      });
    }
    throw new Error('Unexpected origin request: ' + url);
  };

  try {
    const waits = [];
    const ctx = { waitUntil(promise) { waits.push(promise); } };
    const cachedUrl = 'https://worker.test/catalog?limit=24&stream-clone=1';
    const first = await worker.fetch(new Request(cachedUrl), {}, ctx);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).movies[0].id, '59');
    await Promise.all(waits.splice(0));
    const second = await worker.fetch(new Request(cachedUrl), {}, ctx);
    assert.equal(second.headers.get('X-Cache'), 'EDGE-HIT');
    assert.equal((await second.json()).movies[0].id, '59');

    entries.clear();
    versionAvailable = false;
    const resilientUrl = 'https://worker.test/catalog?limit=24&stream-clone=2';
    const resilient = await worker.fetch(new Request(resilientUrl), {}, ctx);
    assert.equal(resilient.status, 200);
    assert.equal((await resilient.json()).movies[0].id, '59');
    await Promise.all(waits.splice(0));
    const resilientHit = await worker.fetch(new Request(resilientUrl), {}, ctx);
    assert.equal(resilientHit.headers.get('X-Cache'), 'EDGE-RESILIENT-HIT');
    assert.equal((await resilientHit.json()).movies[0].id, '59');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('a locked app blocks catalogue responses even when an old catalogue is already cached', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const cache = createCache();
  const request = new Request('https://worker.test/catalog?limit=24');
  const [fresh] = catalogCacheKeys(request.url, '42', 'home');
  await cache.put(fresh, Response.json({ movies: [{ id: '42', movie_name: 'Cached film', movie_link: 'https://archive.org/download/test/movie.mp4' }], total: 1 }));
  globalThis.caches = { default: cache };
  try {
    globalThis.fetch = async url => {
      assert.equal(String(url), 'https://reelboxe.vercel.app/api/movies?appLock=1');
      return Response.json({ locked: true });
    };
    const response = await worker.fetch(request, {}, { waitUntil() {} });
    assert.equal(response.status, 423);
    assert.equal((await response.json()).adminUrl, '/admin');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('a locked app blocks MP4 proxy requests before any Archive.org range request', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = { default: createCache() };
  let archiveCalls = 0;
  try {
    globalThis.fetch = async url => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/movies' && parsed.searchParams.get('appLock') === '1') return Response.json({ locked: true });
      archiveCalls += 1;
      throw new Error('Archive.org must not be reached while the app is locked');
    };
    const response = await worker.fetch(new Request('https://worker.test/stream?url=' + encodeURIComponent('https://archive.org/download/test/movie.mp4'), {
      headers: { Range: 'bytes=0-100' }
    }), {}, { waitUntil() {} });
    assert.equal(response.status, 423);
    assert.equal(archiveCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});
