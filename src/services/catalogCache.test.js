import test from 'node:test';
import assert from 'node:assert/strict';
import {
  categoryCacheScope,
  createCachedLoader,
  mutationCacheScopes,
  resolveCacheScope
} from './catalogCache.js';

function makeCacheHarness({ failGet = false, failSet = false } = {}) {
  const entries = new Map();
  const calls = [];
  const cached = createCachedLoader({
    redisReady: () => true,
    getVersion: async scope => 'v1-' + scope,
    redisPipeline: async commands => {
      calls.push(commands);
      if (commands[0][0] === 'GET') {
        if (failGet) throw new Error('redis read offline');
        return [entries.get(commands[0][1]) ?? null];
      }
      if (commands[0][0] === 'SET') {
        if (failSet) throw new Error('redis write offline');
        entries.set(commands[0][1], commands[0][2]);
        return ['OK'];
      }
      throw new Error('unexpected Redis command');
    },
    onError: () => {}
  });
  return { cached, calls, entries };
}

test('catalogue reads resolve to isolated cache scopes', () => {
  assert.equal(resolveCacheScope({}), 'home');
  assert.equal(resolveCacheScope({ q: 'ali' }), 'search');
  assert.equal(resolveCacheScope({ categories: '1' }), 'categories');
  assert.equal(resolveCacheScope({ category: ' Action  Films ' }), categoryCacheScope('action films'));
  assert.equal(resolveCacheScope({ id: '42' }), 'movie:42');
  assert.equal(resolveCacheScope({ id: 'bad' }), 'movie:invalid');
  assert.equal(resolveCacheScope({ admin: '1' }), 'admin');
});

test('movie mutations invalidate shared views and only the affected movie/category scopes', () => {
  const scopes = mutationCacheScopes({
    movieId: 42,
    categories: ['Action', 'Comedy'],
    categoryListChanged: false
  });
  assert.deepEqual(scopes, ['catalog', 'home', 'search', 'admin', 'movie:42', 'category:action', 'category:comedy']);
  assert.equal(scopes.includes('categories'), false);
});

test('new and deleted movies invalidate the category index', () => {
  const scopes = mutationCacheScopes({ movieIds: [7, '8'], categories: ['Drama'] });
  assert.ok(scopes.includes('categories'));
  assert.ok(scopes.includes('movie:7'));
  assert.ok(scopes.includes('movie:8'));
  assert.ok(scopes.includes('category:drama'));
});

test('warm Redis cache returns a hit without calling the database loader', async () => {
  const harness = makeCacheHarness();
  let loads = 0;
  const first = await harness.cached('home-key', async () => { loads += 1; return { movies: [1] }; }, 60, 'home');
  const second = await harness.cached('home-key', async () => { loads += 1; return { movies: [2] }; }, 60, 'home');
  assert.equal(first.hit, false);
  assert.equal(second.hit, true);
  assert.deepEqual(second.value, { movies: [1] });
  assert.equal(loads, 1);
});

test('simultaneous cold-cache requests share one database read and one Redis write', async () => {
  const harness = makeCacheHarness();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { movies: ['snapshot'] };
  };
  const results = await Promise.all([
    harness.cached('same-key', loader, 60, 'home'),
    harness.cached('same-key', loader, 60, 'home'),
    harness.cached('same-key', loader, 60, 'home')
  ]);
  assert.equal(loads, 1);
  assert.equal(harness.calls.filter(commands => commands[0][0] === 'SET').length, 1);
  assert.ok(results.every(result => result.value.movies[0] === 'snapshot'));
});

test('Redis read outage bypasses cache but calls the database loader only once', async () => {
  const harness = makeCacheHarness({ failGet: true });
  let loads = 0;
  const result = await harness.cached('read-fail', async () => { loads += 1; return { old: 'source' }; }, 60);
  assert.equal(loads, 1);
  assert.equal(result.degraded, true);
  assert.deepEqual(result.value, { old: 'source' });
});

test('Redis write outage does not repeat a successful database read', async () => {
  const harness = makeCacheHarness({ failSet: true });
  let loads = 0;
  const result = await harness.cached('write-fail', async () => { loads += 1; return { fresh: true }; }, 60);
  assert.equal(loads, 1);
  assert.equal(result.degraded, true);
  assert.deepEqual(result.value, { fresh: true });
});

test('database loader errors propagate once instead of being retried as a cache failure', async () => {
  const harness = makeCacheHarness();
  let loads = 0;
  await assert.rejects(
    harness.cached('db-fail', async () => { loads += 1; throw new Error('Neon unavailable'); }, 60),
    /Neon unavailable/
  );
  assert.equal(loads, 1);
});

test('disabled Redis bypass still coalesces concurrent reads', async () => {
  let loads = 0;
  const cached = createCachedLoader({
    redisReady: () => false,
    getVersion: async () => 'unused',
    redisPipeline: async () => { throw new Error('must not run'); }
  });
  const loader = async () => {
    loads += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { ok: true };
  };
  const results = await Promise.all([
    cached('disabled-key', loader, 60),
    cached('disabled-key', loader, 60)
  ]);
  assert.equal(loads, 1);
  assert.ok(results.every(result => result.configured === false));
});


test('Admin-versioned catalogue entries persist in Redis without an expiry', async () => {
  const harness = makeCacheHarness();
  let loads = 0;
  const result = await harness.cached(
    'persistent-home-key',
    async () => { loads += 1; return { movies: ['published'] }; },
    null,
    'home'
  );
  const write = harness.calls.find(commands => commands[0][0] === 'SET');
  assert.equal(loads, 1);
  assert.deepEqual(result.value, { movies: ['published'] });
  assert.equal(write[0].length, 3, 'persistent catalogue writes must not use Redis EX/PX');
  assert.equal(write[0][0], 'SET');
  assert.equal(write[0][1], 'movies:home:vv1-home:persistent-home-key');
});
