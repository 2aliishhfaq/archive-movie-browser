import { neon } from '@neondatabase/serverless';
import { createHash, timingSafeEqual } from 'node:crypto';
import { groupCatalogRowsIntoShelves } from '../src/services/catalogShelves.js';
import { normalizeMovieLinks } from '../src/services/movieLinks.js';
import {
  createAdminSession, verifyAdminSession, readAdminSessionCookie,
  adminSessionSetCookie, adminSessionClearCookie,
} from '../src/server/adminSessionAuth.js';
import { categoryCacheScope, createCachedLoader, mutationCacheScopes, movieCacheScope, normalizeCategory, resolveCacheScope } from '../src/services/catalogCache.js';
export { mutationCacheScopes, resolveCacheScope } from '../src/services/catalogCache.js';

// Stable versioned catalogue entries stay warm for 10 years; mutations rotate the namespace.
const CACHE_TTL = 315_360_000;
const CACHE_VERSION_PREFIX = 'movies:cache-version:';
const MAINTENANCE_KEY = 'reelbox:site:maintenance:v1';
const DEFAULT_MAINTENANCE_MESSAGE = 'We are performing scheduled maintenance. Please check back soon.';
const cacheVersionKey = scope => CACHE_VERSION_PREFIX + scope;
const json = (res, status, body, headers = {}) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.end(JSON.stringify(body));
};
const validId = value => /^\d{1,18}$/.test(String(value ?? ''));

const validPoster = value => {
  if (value === null || value === '') return true;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
};
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
};
export { safeEqual };
export const isAdmin = req => {
  const cookieHeader = String(req.headers.cookie || '');
  const cookie = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('__Host-reelbox_admin='));
  if (!cookie) return false;
  return verifyAdminSession(cookie.slice('__Host-reelbox_admin='.length));
};
const isSameOrigin = req => {
  const origin = req.headers.origin;
  const host = req.headers.host;
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  let originUrl;
  try { originUrl = origin ? new URL(origin) : null; } catch { return false; }
  return fetchSite !== 'cross-site' && originUrl?.protocol === 'https:' && !!host && originUrl.host === host;
};
const ADMIN_RATE_WINDOW_SECONDS = 60;
const ADMIN_AUTH_FAILURE_LIMIT = 10;
const ADMIN_AUTHENTICATED_LIMIT = 60;
function clientIp(req) {
  // Vercel supplies the forwarded client address at the edge. Hash it before storage.
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const address = forwarded || String(req.headers['x-real-ip'] || '').trim() || 'unknown';
  return createHash('sha256').update(address).digest('hex');
}
export async function enforceAdminRateLimit(req, authenticated) {
  if (!redisReady()) return { status: 503, retryAfter: 30, error: 'Admin protection is temporarily unavailable.' };
  const limit = authenticated ? ADMIN_AUTHENTICATED_LIMIT : ADMIN_AUTH_FAILURE_LIMIT;
  const environment = String(process.env.VERCEL_ENV || 'unknown').replace(/[^a-z0-9_-]/gi, '_');
  const key = `reelbox:security:admin:${environment}:${authenticated ? 'auth' : 'fail'}:${clientIp(req)}`;
  try {
    const [, count] = await redisPipeline([
      ['SET', key, '0', 'EX', String(ADMIN_RATE_WINDOW_SECONDS), 'NX'],
      ['INCR', key],
    ]);
    if (Number(count) > limit) return { status: 429, retryAfter: ADMIN_RATE_WINDOW_SECONDS, error: 'Too many admin requests. Please wait before trying again.' };
    return null;
  } catch (error) {
    console.error('admin-rate-limit-unavailable', error.message);
    return { status: 503, retryAfter: 30, error: 'Admin protection is temporarily unavailable.' };
  }
}
const redisConfig = () => ({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});
const redisReady = () => Boolean(redisConfig().url && redisConfig().token);
async function redisPipeline(commands) {
  if (!redisReady()) return null;
  const { url, token } = redisConfig();
  const response = await fetch(url.replace(/\/+$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error('Redis HTTP ' + response.status);
  const entries = await response.json();
  const failed = entries.find(entry => entry.error);
  if (failed) throw new Error('Redis command failed: ' + failed.error);
  return entries.map(entry => entry.result);
}
async function getOrCreateCacheVersion(scope = 'home') {
  const key = cacheVersionKey(scope);
  let [version] = await redisPipeline([['GET', key]]);
  if (version) return String(version);

  // Seed with the current epoch instead of "1". If Redis ever evicts this key,
  // a recreated namespace cannot accidentally resurrect a year-old cache generation.
  const seed = String(Date.now());
  await redisPipeline([['SET', key, seed, 'NX']]);
  [version] = await redisPipeline([['GET', key]]);
  return String(version || seed);
}

const cached = createCachedLoader({
  redisReady,
  getVersion: getOrCreateCacheVersion,
  redisPipeline,
  onError: (event, error) => console.error(event, error.message)
});
async function invalidateCache(scopes = ['home', 'search', 'categories', 'admin']) {
  if (!redisReady()) return false;
  const uniqueScopes = [...new Set(scopes.filter(scope => typeof scope === 'string' && /^[a-z0-9:_%-]{1,180}$/i.test(scope)))];
  if (!uniqueScopes.length) return true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // SET NX + INCR in one Redis pipeline seeds missing keys safely and rotates only
      // the affected generations. Epoch seeds prevent evicted keys reusing old edge ids.
      const seed = String(Date.now());
      await redisPipeline(uniqueScopes.flatMap(scope => [
        ['SET', cacheVersionKey(scope), seed, 'NX'],
        ['INCR', cacheVersionKey(scope)]
      ]));
      return true;
    } catch (error) {
      if (attempt === 2) {
        console.error('redis-invalidation-failed', error.message);
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  return false;
}

async function currentCacheVersion(scope) {
  if (!redisReady() || !scope || !/^(?:home|search|categories|admin|category:[a-z0-9_-]{1,100}|movie:\d{1,18}|movie:invalid)$/i.test(scope)) {
    return { version: null, cacheable: false };
  }
  try {
    return { version: await getOrCreateCacheVersion(scope), cacheable: true };
  } catch (error) {
    console.error('redis-cache-version-unavailable', error.message);
    return { version: null, cacheable: false };
  }
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') { try { return Promise.resolve(req.body ? JSON.parse(req.body) : {}); } catch { return Promise.reject(new Error('Invalid JSON')); } }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 65_536) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
export function validateMovie(body) {
  const movie_name = typeof body.movie_name === 'string' ? body.movie_name.trim() : '';
  const category = typeof body.category === 'string' ? body.category.trim() : null;
  const poster = typeof body.poster === 'string' && body.poster.trim() ? body.poster.trim() : null;
  if (!movie_name || movie_name.length > 240) return 'movie_name is required (max 240 characters)';
  if (category && category.length > 100) return 'category is too long (max 100 characters)';
  if (!validPoster(poster)) return 'poster must be a valid HTTPS URL';

  let movie_links;
  try {
    // The JSONB array is canonical. Old clients can continue sending movie_link only.
    movie_links = normalizeMovieLinks(
      body.movie_links === undefined ? body.movie_link : body.movie_links,
      body.movie_link
    );
  } catch (error) {
    return error.message || 'movie_links must contain valid HTTPS Internet Archive URLs';
  }
  if (!movie_links.length) return 'At least one video URL is required';
  return {
    movie_name,
    category: category || null,
    poster,
    // Keep the first link mirrored for clients and records created before movie_links.
    movie_link: movie_links[0].url,
    movie_links,
  };
}

function pickPlayableFile(files = []) {
  // Keep imported sources browser-friendly. AVI/MKV may be valid archive
  // downloads but are not reliably playable by native browser video elements.
  const extensions = { mp4: 100, m4v: 95, webm: 90, ogv: 70, ogg: 65 };
  return files
    .filter(file => file && typeof file.name === 'string' && file.name.length < 500)
    .map(file => {
      const ext = file.name.split('.').pop().toLowerCase();
      const size = Number(file.size || 0);
      return { file, score: (extensions[ext] || 0) + (size > 5_000_000 ? 5 : 0) };
    })
    .filter(item => item.score > 0 && (!item.file.source || item.file.source === 'original'))
    .sort((a, b) => b.score - a.score || Number(b.file.size || 0) - Number(a.file.size || 0))[0]?.file || null;
}

function archiveDownloadUrl(identifier, filename) {
  return 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' +
    filename.split('/').map(encodeURIComponent).join('/');
}

async function importArchiveMovies(body, sql, res) {
  const requestedQuery = typeof body.query === 'string' ? body.query.trim().slice(0, 120) : '';
  const category = typeof body.category === 'string' ? body.category.trim().slice(0, 100) : '';
  const limit = Math.min(5, Math.max(1, Number.parseInt(body.limit, 10) || 5));
  const safeQuery = requestedQuery
    .replaceAll('"', '')
    .replaceAll('[', ' ').replaceAll(']', ' ')
    .replaceAll('{', ' ').replaceAll('}', ' ')
    .replaceAll(':', ' ').replaceAll('*', ' ')
    .split(' ').filter(Boolean).join(' ');
  const searchQuery = safeQuery
    ? 'mediatype:movies AND (' + safeQuery + ')'
    : 'mediatype:movies AND collection:feature_films';

  const searchUrl = new URL('https://archive.org/advancedsearch.php');
  searchUrl.searchParams.set('q', searchQuery);
  searchUrl.searchParams.append('fl[]', 'identifier');
  searchUrl.searchParams.append('fl[]', 'title');
  searchUrl.searchParams.set('rows', String(limit));
  searchUrl.searchParams.set('page', '1');
  searchUrl.searchParams.set('output', 'json');
  searchUrl.searchParams.append('sort[]', 'downloads desc');

  try {
    const searchResponse = await fetch(searchUrl, { signal: AbortSignal.timeout(9000) });
    if (!searchResponse.ok) throw new Error('Internet Archive search HTTP ' + searchResponse.status);
    const searchData = await searchResponse.json();
    const docs = searchData?.response?.docs || [];
    if (!docs.length) {
      return json(res, 200, { imported: [], importedCount: 0, skippedCount: 0, totalFound: 0, message: 'No matching Internet Archive films were found.' });
    }

    const seen = new Set();
    const processed = await Promise.all(docs.map(async doc => {
      const identifier = String(doc.identifier || '').trim();
      if (!/^[a-zA-Z0-9._-]{1,200}$/.test(identifier) || seen.has(identifier)) return null;
      seen.add(identifier);
      try {
        const metadataResponse = await fetch('https://archive.org/metadata/' + encodeURIComponent(identifier), {
          signal: AbortSignal.timeout(7000),
        });
        if (!metadataResponse.ok) return null;
        const metadataData = await metadataResponse.json();
        const metadata = metadataData.metadata || {};
        const mediaFile = pickPlayableFile(metadataData.files);
        if (!mediaFile) return null;

        const movieLink = archiveDownloadUrl(identifier, mediaFile.name);
        const existing = await sql`SELECT id FROM public.movies WHERE movie_link = ${movieLink} LIMIT 1`;
        if (existing.length) return null;

        const title = String(metadata.title || doc.title || identifier).trim().slice(0, 240);
        const poster = 'https://archive.org/services/img/' + encodeURIComponent(identifier);
        const rawSubject = metadata.subject;
        const firstSubject = Array.isArray(rawSubject) ? rawSubject[0] : rawSubject;
        const movieCategory = category || (typeof firstSubject === 'string' && firstSubject.trim()
          ? firstSubject.trim().slice(0, 100) : 'Feature Films');
        const rows = await sql`INSERT INTO public.movies (movie_name, category, poster, movie_link)
          VALUES (${title}, ${movieCategory}, ${poster}, ${movieLink})
          RETURNING id, movie_name, category, poster, movie_link`;
        return rows[0] || null;
      } catch (error) {
        console.error('archive-import-item-failed', identifier, error.message);
        return null;
      }
    }));

    const imported = processed.filter(Boolean);
    const skippedCount = docs.length - imported.length;
    const cacheScopes = imported.length ? mutationCacheScopes({
      movieIds: imported.map(movie => movie.id),
      categories: imported.map(movie => movie.category),
      categoryListChanged: true
    }) : [];
    const cacheInvalidated = imported.length ? await invalidateCache(cacheScopes) : true;
    return json(res, 200, {
      imported,
      cacheScopes,
      cacheInvalidated,
      importedCount: imported.length,
      skippedCount,
      totalFound: docs.length,
      message: imported.length ? 'Internet Archive films imported successfully.' : 'No new playable films were imported. Existing records and unsupported formats were skipped.',
    });
  } catch (error) {
    console.error('archive-import-failed', error.message);
    return json(res, 502, { error: 'Internet Archive import failed. Please retry in a moment.' });
  }
}

export default async function handler(req, res) {
  const method = req.method || 'GET';
  // Keep admin session endpoints inside this existing function so the Hobby
  // deployment stays within Vercel's serverless-function count limit.
  if (method === 'GET' && req.query?.adminSession === '1') {
    const authenticated = verifyAdminSession(readAdminSessionCookie(req.headers.cookie));
    return json(res, 200, { authenticated }, { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', 'Pragma': 'no-cache' });
  }
  if (method === 'DELETE' && req.query?.adminSession === '1') {
    if (!isSameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
    return json(res, 200, { authenticated: false }, { 'Set-Cookie': adminSessionClearCookie(), 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' });
  }
  if (method === 'POST') {
    let postBody;
    try { postBody = await readBody(req); }
    catch { return json(res, 400, { error: 'Invalid request body.' }); }
    req.body = postBody;
    if (postBody.action === 'admin-session-login') {
      if (!isSameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
      const password = typeof postBody.password === 'string' ? postBody.password : '';
      const authenticated = safeEqual(password, process.env.MOVIES_ADMIN_TOKEN);
      const limited = await enforceAdminRateLimit(req, authenticated);
      if (limited) return json(res, limited.status, { error: limited.error }, { 'Retry-After': String(limited.retryAfter) });
      if (!authenticated) return json(res, 401, { error: 'Incorrect password. Access denied.' });
      try {
        const session = createAdminSession();
        return json(res, 200, { authenticated: true, expiresIn: 8 * 60 * 60 }, { 'Set-Cookie': adminSessionSetCookie(session), 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' });
      } catch (error) {
        console.error('admin-session-create-failed', error.message);
        return json(res, 503, { error: 'Admin session service is unavailable.' });
      }
    }
  }
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) {
    res.setHeader('Allow', 'GET, POST, PUT, DELETE');
    return json(res, 405, { error: 'Method not allowed' });
  }
  const adminIntent = method !== 'GET' || req.query?.admin === '1';
  if (adminIntent) {
    const authenticated = isAdmin(req);
    const limited = await enforceAdminRateLimit(req, authenticated);
    if (limited) return json(res, limited.status, { error: limited.error }, {
      'Retry-After': String(limited.retryAfter),
      ...(limited.status === 429 ? { 'X-RateLimit-Limit': String(authenticated ? ADMIN_AUTHENTICATED_LIMIT : ADMIN_AUTH_FAILURE_LIMIT), 'X-RateLimit-Status': 'limited' } : { 'X-RateLimit-Status': 'unavailable' })
    });
    if (!authenticated) return json(res, 401, { error: 'Admin authorization required' });
    if (method !== 'GET' && !isSameOrigin(req)) {
      return json(res, 403, { error: 'Cross-origin admin request blocked.' });
    }
  }

  // Maintenance status is deliberately uncached and stored in Redis so the admin
  // switch takes effect across serverless instances without a redeploy.
  if (method === 'GET' && req.query?.maintenance === '1') {
    try {
      const [raw] = await redisPipeline([['GET', MAINTENANCE_KEY]]);
      const state = raw ? JSON.parse(raw) : {};
      return json(res, 200, { enabled: state.enabled === true, message: typeof state.message === 'string' ? state.message : DEFAULT_MAINTENANCE_MESSAGE, updatedAt: state.updatedAt || null }, { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', 'Pragma': 'no-cache', 'Surrogate-Control': 'no-store' });
    } catch (error) {
      console.error('maintenance-status-unavailable', error.message);
      return json(res, 503, { error: 'Maintenance status is temporarily unavailable.' }, { 'Retry-After': '10' });
    }
  }

  // Admin routes remain accessible while maintenance is enabled. Every public
  // catalogue/API read is blocked server-side as well as by the client UI.
  if (method === 'GET' && req.query?.admin !== '1') {
    try {
      const [raw] = await redisPipeline([['GET', MAINTENANCE_KEY]]);
      const state = raw ? JSON.parse(raw) : {};
      if (state.enabled === true) return json(res, 503, { maintenance: true, message: typeof state.message === 'string' ? state.message : DEFAULT_MAINTENANCE_MESSAGE }, { 'Retry-After': '60', 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' });
    } catch (error) {
      console.error('maintenance-enforcement-unavailable', error.message);
      return json(res, 503, { maintenance: true, message: 'ReelBox is temporarily unavailable. Please try again shortly.' }, { 'Retry-After': '10' });
    }
  }

  // The edge checks one small generation per view; admin writes rotate only affected scopes.
  if (method === 'GET' && req.query?.cacheVersion === '1') {
    const requestedScope = String(req.query?.scope || 'home');
    const scope = requestedScope === 'category' && normalizeCategory(req.query?.category)
      ? categoryCacheScope(req.query.category)
      : requestedScope === 'movie' && validId(req.query?.id)
        ? movieCacheScope(req.query.id)
        : ['home', 'search', 'categories', 'admin'].includes(requestedScope) ? requestedScope : null;
    const state = await currentCacheVersion(scope);
    return json(res, 200, state, {
      'Cache-Control': 'no-store, max-age=0',
      'X-Movies-Cache-Version': state.version || 'uncacheable'
    });
  }
  const sql = process.env.DATABASE_URL
    ? neon(process.env.DATABASE_URL, { fetchOptions: { signal: AbortSignal.timeout(8000) } })
    : null;
  try {
    if (method === 'GET') {
      if (!sql) return json(res, 503, { error: 'Database is not configured' });
      const adminView = req.query?.admin === '1';
      if (adminView && !isAdmin(req)) return json(res, 401, { error: 'Admin authorization required' });
      const id = req.query?.id;
      const q = String(req.query?.q || '').trim().slice(0, 100);
      const category = String(req.query?.category || '').trim().slice(0, 100);
      const withCategories = !adminView && req.query?.withCategories === '1';
      const grouped = !adminView && req.query?.grouped === '1';
      const shelfLimit = Math.min(8, Math.max(1, Number.parseInt(req.query?.shelfLimit, 10) || 8));
      const limit = Math.min(adminView ? 500 : 100, Math.max(1, Number.parseInt(req.query?.limit, 10) || 24));
      const offset = Math.max(0, Number.parseInt(req.query?.offset, 10) || 0);
      const key = JSON.stringify({ id: id || null, q, category, limit, offset, categories: req.query?.categories === '1', withCategories, grouped, shelfLimit });
      const cacheScope = resolveCacheScope(req.query, adminView);
      const result = await cached((adminView ? 'admin:' : '') + key, async () => {
        if (id !== undefined) {
          if (!validId(id)) return { movie: null };
          const rows = await sql`SELECT id, movie_name, category, poster, movie_link, movie_links FROM public.movies WHERE id = ${String(id)} LIMIT 1`;
          return { movie: rows[0] || null };
        }
        if (req.query?.categories === '1') {
          const rows = await sql`SELECT DISTINCT ON (LOWER(REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g'))) REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g') AS category
            FROM public.movies
            WHERE category IS NOT NULL AND BTRIM(category) <> ''
            ORDER BY LOWER(REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g')) ASC, REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g') ASC`;
          return { categories: rows.map(row => row.category) };
        }
        if (grouped) {
          const rows = await sql`WITH normalized AS (
              SELECT id, movie_name, poster, movie_link, movie_links,
                CASE
                  WHEN category IS NULL OR BTRIM(category) = '' THEN 'Uncategorized'
                  ELSE REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g')
                END AS category_label
              FROM public.movies
            ),
            ranked AS (
              SELECT id, movie_name, poster, movie_link, movie_links, category_label,
                FIRST_VALUE(category_label) OVER (PARTITION BY LOWER(category_label) ORDER BY id DESC) AS shelf_category,
                ROW_NUMBER() OVER (PARTITION BY LOWER(category_label) ORDER BY id DESC) AS shelf_rank,
                COUNT(*) OVER (PARTITION BY LOWER(category_label))::bigint AS category_total
              FROM normalized
            )
            SELECT id, movie_name, shelf_category AS category, poster, movie_link, movie_links, shelf_rank, category_total
            FROM ranked
            WHERE shelf_rank <= ${shelfLimit}
            ORDER BY LOWER(category_label) ASC, shelf_rank ASC`;
          const shelves = groupCatalogRowsIntoShelves(rows, shelfLimit);
          return {
            categories: shelves.map(shelf => shelf.category),
            shelves,
            total: shelves.reduce((sum, shelf) => sum + shelf.total, 0),
            shelfLimit,
          };
        }
        const queryRows = sql`SELECT id, movie_name, category, poster, movie_link, movie_links FROM public.movies WHERE (${q} = '' OR movie_name ILIKE ${'%' + q + '%'}) AND (${category} = '' OR LOWER(REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g')) = LOWER(REGEXP_REPLACE(BTRIM(${category}), '[[:space:]]+', ' ', 'g'))) ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`;
        const queryCount = sql`SELECT COUNT(*)::bigint AS total FROM public.movies WHERE (${q} = '' OR movie_name ILIKE ${'%' + q + '%'}) AND (${category} = '' OR LOWER(REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g')) = LOWER(REGEXP_REPLACE(BTRIM(${category}), '[[:space:]]+', ' ', 'g'))) `;
        const categoryQuery = withCategories
          ? sql`SELECT DISTINCT ON (LOWER(REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g'))) REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g') AS category
              FROM public.movies
              WHERE category IS NOT NULL AND BTRIM(category) <> ''
              ORDER BY LOWER(REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g')) ASC, REGEXP_REPLACE(BTRIM(category), '[[:space:]]+', ' ', 'g') ASC`
          : Promise.resolve(null);
        const [rows, countRows, categoryRows] = await Promise.all([queryRows, queryCount, categoryQuery]);
        return {
          movies: rows,
          total: Number(countRows[0]?.total || 0),
          limit,
          offset,
          ...(withCategories ? { categories: categoryRows.map(row => row.category) } : {})
        };
      }, CACHE_TTL, cacheScope);
      return json(res, 200, result.value, {
        'X-Cache': result.hit ? 'HIT' : result.degraded ? 'BYPASS-ERROR' : result.configured ? 'MISS' : 'DISABLED',
        // Redis is the canonical catalogue cache; don't let Vercel's CDN
        // retain an older response after the Redis cache version is advanced.
        'Cache-Control': 'no-store, max-age=0',
      });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      if (body.action === 'maintenance') {
        if (!redisReady()) return json(res, 503, { error: 'Maintenance control requires the configured Upstash Redis connection.' });
        const enabled = body.enabled === true;
        const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim().slice(0, 240) : DEFAULT_MAINTENANCE_MESSAGE;
        const state = { enabled, message, updatedAt: new Date().toISOString() };
        await redisPipeline([['SET', MAINTENANCE_KEY, JSON.stringify(state)]]);
        return json(res, 200, { success: true, ...state }, { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' });
      }
      if (body.action === 'refresh-cache') {
        const requestedScopes = Array.isArray(body.cacheScopes) ? body.cacheScopes : [];
        const cacheScopes = [...new Set(requestedScopes.filter(scope => typeof scope === 'string' &&
          /^(?:home|search|categories|admin|category:[a-z0-9_-]{1,100}|movie:\d{1,18})$/i.test(scope)))];
        if (!cacheScopes.length) return json(res, 400, { error: 'Valid cache scopes are required.' });
        const cacheInvalidated = await invalidateCache(cacheScopes);
        return json(res, 200, { cacheInvalidated, cacheScopes });
      }
      if (!sql) return json(res, 503, { error: 'Database is not configured' });
      if (body.action === 'import') return await importArchiveMovies(body, sql, res);
      const movie = validateMovie(body);
      if (typeof movie === 'string') return json(res, 400, { error: movie });
      const rows = await sql`INSERT INTO public.movies (movie_name, category, poster, movie_link, movie_links)
        VALUES (${movie.movie_name}, ${movie.category}, ${movie.poster}, ${movie.movie_link}, ${JSON.stringify(movie.movie_links)}::jsonb)
        RETURNING id, movie_name, category, poster, movie_link, movie_links`;
      const cacheScopes = mutationCacheScopes({ movieId: rows[0]?.id, categories: [movie.category], categoryListChanged: true });
      const cacheInvalidated = await invalidateCache(cacheScopes);
      return json(res, 201, { movie: rows[0], cacheInvalidated, cacheScopes });
    }
    const body = await readBody(req);
    if (!sql) return json(res, 503, { error: 'Database is not configured' });
    if (!validId(body.id)) return json(res, 400, { error: 'A valid numeric id is required' });
    if (method === 'PUT') {
      const movie = validateMovie(body);
      if (typeof movie === 'string') return json(res, 400, { error: movie });
      const previousRows = await sql`SELECT category FROM public.movies WHERE id = ${String(body.id)} LIMIT 1`;
      if (!previousRows.length) return json(res, 404, { error: 'Movie not found' });
      const previousCategory = previousRows[0].category;
      const rows = await sql`UPDATE public.movies SET movie_name = ${movie.movie_name}, category = ${movie.category}, poster = ${movie.poster}, movie_link = ${movie.movie_link}, movie_links = ${JSON.stringify(movie.movie_links)}::jsonb
        WHERE id = ${String(body.id)}
          AND (movie_name IS DISTINCT FROM ${movie.movie_name}
            OR category IS DISTINCT FROM ${movie.category}
            OR poster IS DISTINCT FROM ${movie.poster}
            OR movie_link IS DISTINCT FROM ${movie.movie_link}
            OR movie_links IS DISTINCT FROM ${JSON.stringify(movie.movie_links)}::jsonb)
        RETURNING id, movie_name, category, poster, movie_link, movie_links`;
      if (!rows.length) {
        const existing = await sql`SELECT id, movie_name, category, poster, movie_link, movie_links FROM public.movies WHERE id = ${String(body.id)} LIMIT 1`;
        if (!existing.length) return json(res, 404, { error: 'Movie not found' });
        return json(res, 200, { movie: existing[0], unchanged: true });
      }
      const categoryChanged = String(previousCategory || '').trim() !== String(movie.category || '').trim();
      const cacheScopes = mutationCacheScopes({ movieId: rows[0].id, categories: [previousCategory, movie.category], categoryListChanged: categoryChanged });
      const cacheInvalidated = await invalidateCache(cacheScopes);
      return json(res, 200, { movie: rows[0], unchanged: false, cacheInvalidated, cacheScopes });
    }
    const rows = await sql`DELETE FROM public.movies WHERE id = ${String(body.id)} RETURNING id, category`;
    if (!rows.length) return json(res, 404, { error: 'Movie not found' });
    const cacheScopes = mutationCacheScopes({ movieId: rows[0].id, categories: [rows[0].category], categoryListChanged: true });
    const cacheInvalidated = await invalidateCache(cacheScopes);
    return json(res, 200, { deleted: true, id: String(rows[0].id), cacheInvalidated, cacheScopes });
  } catch (error) {
    console.error('movies-api-error', error.message);
    return json(res, 503, { error: 'Movie service temporarily unavailable' }, { 'Retry-After': '30' });
  }
}
