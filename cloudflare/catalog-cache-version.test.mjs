import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogCacheKeys, catalogFallbackCacheKey, catalogVersionCacheKeys, readCatalogCacheVersion, resolveCachedCatalogVersion } from './archive-movie-proxy.js';

test('catalogue cache keys are versioned so mutations cannot reuse previous catalogue entries', () => {
  const [oldFresh, oldStale] = catalogCacheKeys('https://worker.test/catalog?limit=24&offset=0', '12');
  const [newFresh, newStale] = catalogCacheKeys('https://worker.test/catalog?limit=24&offset=0', '13');
  assert.notEqual(oldFresh.url, newFresh.url);
  assert.notEqual(oldStale.url, newStale.url);
  assert.match(newFresh.url, /v4\/catalog\/13\/fresh/);
  assert.match(newStale.url, /v4\/catalog\/13\/stale/);
  assert.match(newFresh.url, /limit=24/);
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

    globalThis.fetch = async () => Response.json({ version: null, cacheable: false });
    assert.equal(await readCatalogCacheVersion(), null);

    globalThis.fetch = async () => new Response('unavailable', { status: 503 });
    assert.equal(await readCatalogCacheVersion(), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('outage fallback uses a separate versioned cache key from canonical catalogue data', () => {
  const [fresh] = catalogCacheKeys('https://worker.test/catalog?limit=24&offset=0', '42');
  const fallback = catalogFallbackCacheKey('https://worker.test/catalog?limit=24&offset=0', '42');
  assert.match(fresh.url, /v4\/catalog\/42\/fresh/);
  assert.match(fallback.url, /v4\/catalog\/42\/fallback/);
  assert.notEqual(fresh.url, fallback.url);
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

test('catalogue version pointer uses distinct 15-second fresh and one-year stale edge keys', async () => {
  const [fresh, stale] = catalogVersionCacheKeys('https://worker.test/catalog?limit=24');
  assert.match(fresh.url, /v5\/catalog-version\/fresh/);
  assert.match(stale.url, /v5\/catalog-version\/stale/);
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
    assert.equal((await cache.match(fresh)).headers.get('Cache-Control'), 'public, max-age=15');
    assert.equal((await cache.match(stale)).headers.get('Cache-Control'), 'public, max-age=31536000');

    assert.equal(await resolveCachedCatalogVersion('https://worker.test/catalog', cache, ctx), '42');
    assert.equal(originCalls, 1, 'fresh pointer hit should avoid another Vercel/Redis version check');
  } finally {
    globalThis.fetch = originalFetch;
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
