const validId = value => /^\d{1,18}$/.test(String(value ?? ''));

export function normalizeCategory(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s]+/g, ' ').slice(0, 100);
}

export function categoryCacheScope(value) {
  return 'category:' + encodeURIComponent(normalizeCategory(value))
    .replace(/%/g, '_').replace(/[^a-z0-9_-]/gi, '-').toLowerCase().slice(0, 100);
}

export const movieCacheScope = value => 'movie:' + String(value);

export function resolveCacheScope(query = {}, adminView = false) {
  if (adminView || query.admin === '1') return 'admin';
  if (query.categories === '1') return 'categories';
  if (query.id !== undefined) return validId(query.id) ? movieCacheScope(query.id) : 'movie:invalid';
  if (String(query.q || '').trim()) return 'search';
  if (String(query.category || '').trim()) return categoryCacheScope(query.category);
  return 'home';
}

export function mutationCacheScopes({ movieId, movieIds = [], categories = [], categoryListChanged = true } = {}) {
  const scopes = ['catalog', 'home', 'search', 'admin'];
  if (categoryListChanged) scopes.push('categories');
  if (movieId !== undefined && movieId !== null && validId(movieId)) scopes.push(movieCacheScope(movieId));
  for (const id of movieIds) if (validId(id)) scopes.push(movieCacheScope(id));
  for (const category of categories) scopes.push(categoryCacheScope(normalizeCategory(category) ? category : 'Uncategorized'));
  return [...new Set(scopes)];
}

// One in-flight read per cache key prevents a cold-cache burst from stampeding Neon.
// Redis failures bypass caching, but never cause the database loader to run twice.
export function createCachedLoader({ redisReady, getVersion, redisPipeline, onError = () => {} }) {
  const inFlight = new Map();

  async function loadOnce(key, load) {
    if (inFlight.has(key)) return inFlight.get(key);
    const pending = Promise.resolve().then(load);
    inFlight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    }
  }

  return async function cached(key, load, ttl, scope = 'home') {
    const bypassKey = 'bypass:' + scope + ':' + key;
    if (!redisReady()) {
      return { value: await loadOnce(bypassKey, load), hit: false, configured: false };
    }

    let cacheKey;
    try {
      const version = await getVersion(scope);
      cacheKey = 'movies:' + scope + ':v' + version + ':' + key;
      const [stored] = await redisPipeline([['GET', cacheKey]]);
      if (stored) {
        try {
          return { value: JSON.parse(stored), hit: true, configured: true };
        } catch (error) {
          onError('redis-cache-invalid-json', error);
        }
      }
    } catch (error) {
      onError('redis-cache-read-failed', error);
      return { value: await loadOnce(bypassKey, load), hit: false, configured: true, degraded: true };
    }

    const result = await loadOnce(cacheKey, async () => {
      const value = await load();
      try {
        const command = ['SET', cacheKey, JSON.stringify(value)];
        // A versioned catalogue generation stays warm until Admin changes it.
        // TTL remains available for callers that explicitly provide one.
        if (Number.isFinite(ttl) && ttl > 0) command.push('EX', String(Math.floor(ttl)));
        await redisPipeline([command]);
        return { value, degraded: false };
      } catch (error) {
        onError('redis-cache-write-failed', error);
        return { value, degraded: true };
      }
    });
    return { value: result.value, hit: false, configured: true, ...(result.degraded ? { degraded: true } : {}) };
  };
}
