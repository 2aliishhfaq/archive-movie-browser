const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Range,If-Range,If-None-Match,If-Modified-Since",
  "Access-Control-Expose-Headers": "Content-Length,Content-Range,Accept-Ranges,ETag,Last-Modified,Content-Disposition,X-Cache,X-Data-Source,X-Origin-Cache,X-Stream-Proxy,X-Range-Cache,X-Range-Chunk-Bytes,X-Range-First-Chunk-Bytes"
};
const allowed = host => host === "archive.org" || host.endsWith(".archive.org");
function isAllowedArchiveUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return url.protocol === "https:" && allowed(url.hostname.toLowerCase()) && !url.username && !url.password && (!url.port || url.port === "443");
  } catch { return false; }
}
const jsonHeaders = { ...cors, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const CATALOG_ORIGIN = "https://reelboxe.vercel.app/api/movies";
const APP_LOCK_ORIGIN = "https://reelboxe.vercel.app/api/movies?appLock=1";
const APP_LOCK_CACHE_TTL = 1; // Propagate lock changes within one second without adding an origin round trip per MP4 byte range.
const APP_LOCK_STALE_TTL = 86_400; // Last-known lock state during Redis/Vercel outages; fresh state always wins.
// Version pointers are tiny and shared at the edge. Keep them for one second so a
// successful Admin mutation becomes visible on the next active-client revision poll.
const CATALOG_VERSION_TTL = 1;
const CATALOG_VERSION_STALE_TTL = 86_400; // Bound outage-time use of an old version pointer to 24 hours.
const CATALOG_TTL = 86_400; // One-day fresh edge copy; the Redis generation remains persistent until an Admin mutation.
const CATALOG_RESILIENT_TTL = 60; // Short edge shield when Redis cache generations are unavailable.
const CATALOG_STALE_TTL = 604_800; // Seven-day stale edge snapshot for outages.
const CATALOG_LAST_GOOD_TTL = 2_592_000; // Thirty-day recovery copy; canonical Redis catalogue has no expiry.

function withHeaders(response, extra = {}) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}


export function appLockCacheKey(requestUrl) {
  const request = new URL(requestUrl);
  const key = new URL(request.origin);
  key.pathname = "/__edge_cache/v8/app-lock/status";
  return new Request(key.toString());
}

export function appLockStaleCacheKey(requestUrl) {
  const request = new URL(requestUrl);
  const key = new URL(request.origin);
  key.pathname = "/__edge_cache/v8/app-lock/last-known";
  return new Request(key.toString());
}

export async function readAppLockStatus(requestUrl, cache) {
  const key = appLockCacheKey(requestUrl);
  const staleKey = appLockStaleCacheKey(requestUrl);
  if (cache) {
    try {
      const cached = await cache.match(key);
      if (cached) {
        const state = await cached.json();
        if (typeof state?.locked === "boolean") return state;
      }
    } catch { /* Verify with the authoritative Vercel lock endpoint. */ }
  }

  try {
    const response = await fetch(APP_LOCK_ORIGIN, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache", Pragma: "no-cache" },
      cache: "no-store",
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error("App lock status HTTP " + response.status);
    const state = await response.json();
    if (typeof state?.locked !== "boolean") throw new Error("App lock status response is invalid");

    if (cache) {
      const fresh = Response.json(state, {
        headers: { ...jsonHeaders, "Cache-Control": "public, max-age=" + APP_LOCK_CACHE_TTL }
      });
      const stale = Response.json(state, {
        headers: { ...jsonHeaders, "Cache-Control": "public, max-age=" + APP_LOCK_STALE_TTL }
      });
      try {
        await Promise.all([cache.put(key, fresh), cache.put(staleKey, stale)]);
      } catch { /* Cache writes must not break an authoritative access decision. */ }
    }
    return state;
  } catch (error) {
    if (cache) {
      try {
        const stale = await cache.match(staleKey);
        if (stale) {
          const state = await stale.json();
          if (typeof state?.locked === "boolean") return { ...state, stale: true };
        }
      } catch { /* No last-known state: keep the fail-closed access policy. */ }
    }
    throw error;
  }
}

async function guardAppLock(request) {
  try {
    const state = await readAppLockStatus(request.url, globalThis.caches?.default);
    if (!state.locked) return null;
    return Response.json(
      { error: "ReelBox is locked. Administrator sign-in is required.", adminUrl: "/admin" },
      { status: 423, headers: jsonHeaders }
    );
  } catch {
    // Fail closed: a missing lock-state check must never make an old cached catalogue public.
    return Response.json(
      { error: "Unable to verify ReelBox access. Please retry or sign in as Admin.", adminUrl: "/admin" },
      { status: 503, headers: { ...jsonHeaders, "Retry-After": "5" } }
    );
  }
}

export function catalogScope(url) {
  const params = url instanceof URL ? url.searchParams : new URL(url).searchParams;
  if (params.get("admin") === "1") return "admin";
  if (params.get("categories") === "1") return "categories";
  const id = params.get("id");
  if (id !== null) return /^\d{1,18}$/.test(id) ? "movie:" + id : "movie:invalid";
  if ((params.get("q") || "").trim()) return "search";
  const category = (params.get("category") || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (category) return "category:" + encodeURIComponent(category.slice(0, 100)).replace(/%/g, "_").replace(/[^a-z0-9_-]/gi, "-").toLowerCase().slice(0, 100);
  return "home";
}

export function catalogCacheKeys(requestUrl, version, scope = "home") {
  const request = new URL(requestUrl);
  const fresh = new URL(request.origin);
  fresh.pathname = "/__edge_cache/v8/catalog/" + encodeURIComponent(scope) + "/" + encodeURIComponent(version) + "/fresh";
  fresh.search = request.search;
  const stale = new URL(request.origin);
  stale.pathname = "/__edge_cache/v8/catalog/" + encodeURIComponent(scope) + "/" + encodeURIComponent(version) + "/stale";
  stale.search = request.search;
  return [new Request(fresh.toString()), new Request(stale.toString())];
}

export function catalogVersionCacheKeys(requestUrl, scope = "home") {
  const request = new URL(requestUrl);
  const fresh = new URL(request.origin);
  fresh.pathname = "/__edge_cache/v8/catalog-version/" + encodeURIComponent(scope) + "/fresh";
  const stale = new URL(request.origin);
  stale.pathname = "/__edge_cache/v8/catalog-version/" + encodeURIComponent(scope) + "/stale";
  return [new Request(fresh.toString()), new Request(stale.toString())];
}

export function catalogLastGoodCacheKey(requestUrl, scope = "home") {
  const request = new URL(requestUrl);
  const lastGood = new URL(request.origin);
  lastGood.pathname = "/__edge_cache/v8/catalog/" + encodeURIComponent(scope) + "/last-good";
  lastGood.search = request.search;
  return new Request(lastGood.toString());
}

export function catalogResilientCacheKey(requestUrl, scope = "home") {
  const request = new URL(requestUrl);
  const fresh = new URL(request.origin);
  fresh.pathname = "/__edge_cache/v8/catalog-resilient/" + encodeURIComponent(scope) + "/fresh";
  fresh.search = request.search;
  return new Request(fresh.toString());
}

function isPublishedMovieRecord(movie) {
  const id = String(movie?.id ?? "");
  const link = typeof movie?.movie_link === "string" ? movie.movie_link.trim() : "";
  return /^[0-9]{1,18}$/.test(id) &&
    typeof movie?.movie_name === "string" &&
    Boolean(movie.movie_name.trim()) &&
    /^https:\/\//i.test(link);
}

/**
 * The public catalogue may contain only records with real numeric IDs from the
 * Admin-managed database. Archive.org metadata/search records have no such ID.
 */
export function isPublishedCatalogPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (Array.isArray(payload.movies)) return payload.movies.every(isPublishedMovieRecord);
  if (Array.isArray(payload.shelves)) {
    return payload.shelves.every(shelf =>
      shelf &&
      typeof shelf.category === "string" &&
      Boolean(shelf.category.trim()) &&
      Array.isArray(shelf.movies) &&
      shelf.movies.every(isPublishedMovieRecord)
    );
  }
  if (Array.isArray(payload.categories)) {
    return payload.categories.every(category => typeof category === "string" && Boolean(category.trim()));
  }
  if (Object.prototype.hasOwnProperty.call(payload, "movie")) {
    return payload.movie === null || isPublishedMovieRecord(payload.movie);
  }
  return false;
}

function scheduleCacheWrites(cache, entries, ctx) {
  // Cache API writes are an optimization only. A synchronous Cache API failure
  // must never turn a valid catalogue response into a 503 for the visitor.
  const writes = Promise.resolve()
    .then(() => Promise.all(entries.map(([key, response]) => cache.put(key, response))))
    .catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(writes);
  else return writes;
}

async function cacheCatalogResponse(cache, freshKey, staleKey, lastGoodKey, body, source, ctx) {
  const baseHeaders = new Headers({
    ...cors,
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Data-Source": source
  });
  const responseWithTtl = ttl => new Response(body, {
    status: 200,
    headers: new Headers([...baseHeaders, ["Cache-Control", "public, max-age=" + ttl]])
  });
  const freshResponse = responseWithTtl(CATALOG_TTL);
  await scheduleCacheWrites(cache, [
    // Cache.put consumes the supplied Response body, so keep the visitor copy untouched.
    [freshKey, freshResponse.clone()],
    [staleKey, responseWithTtl(CATALOG_STALE_TTL)],
    [lastGoodKey, responseWithTtl(CATALOG_LAST_GOOD_TTL)]
  ], ctx);
  return withHeaders(freshResponse, { "X-Cache": "EDGE-MISS", "Cache-Control": "no-store" });
}

async function cacheResilientCatalogResponse(cache, freshKey, lastGoodKey, body, ctx) {
  const headers = new Headers({
    ...cors,
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=" + CATALOG_RESILIENT_TTL,
    "X-Data-Source": "database"
  });
  const fresh = new Response(body, { status: 200, headers });
  const lastGood = new Response(body, { status: 200, headers: new Headers({
    ...cors,
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=" + CATALOG_LAST_GOOD_TTL,
    "X-Data-Source": "database"
  }) });
  // Cache.put consumes its input stream; return the untouched fresh response to the visitor.
  await scheduleCacheWrites(cache, [[freshKey, fresh.clone()], [lastGoodKey, lastGood]], ctx);
  return withHeaders(fresh, { "X-Cache": "EDGE-RESILIENT-MISS", "Cache-Control": "no-store" });
}

export async function readCatalogCacheVersion(scope = "home", requestUrl = "https://worker.invalid/catalog") {
  const versionUrl = new URL(CATALOG_ORIGIN);
  const request = new URL(requestUrl);
  versionUrl.searchParams.set('cacheVersion', '1');
  if (scope.startsWith("category:")) { versionUrl.searchParams.set("scope", "category"); versionUrl.searchParams.set("category", request.searchParams.get("category") || ""); }
  else if (scope.startsWith("movie:")) { versionUrl.searchParams.set("scope", "movie"); versionUrl.searchParams.set("id", request.searchParams.get("id") || ""); }
  else versionUrl.searchParams.set("scope", scope);
  try {
    const response = await fetch(versionUrl.toString(), {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) return null;
    const state = await response.json();
    return state?.cacheable === true && /^[0-9]{1,24}$/.test(String(state.version))
      ? String(state.version)
      : null;
  } catch {
    return null;
  }
}

export async function resolveCachedCatalogVersion(requestUrl, cache, ctx, scopeOverride = null) {
  const scope = scopeOverride || catalogScope(new URL(requestUrl));
  const [freshKey, staleKey] = catalogVersionCacheKeys(requestUrl, scope);
  try {
    const cached = await cache.match(freshKey);
    if (cached) {
      const version = (await cached.text()).trim();
      if (/^[0-9]{1,24}$/.test(version)) return version;
    }
  } catch { /* Try the origin pointer and then the long-lived stale pointer. */ }

  const version = await readCatalogCacheVersion(scope, requestUrl);
  if (version) {
    const fresh = new Response(version, { headers: { "Cache-Control": "public, max-age=" + CATALOG_VERSION_TTL } });
    const stale = new Response(version, { headers: { "Cache-Control": "public, max-age=" + CATALOG_VERSION_STALE_TTL } });
    await scheduleCacheWrites(cache, [[freshKey, fresh], [staleKey, stale]], ctx);
    return version;
  }

  try {
    const stale = await cache.match(staleKey);
    if (stale) {
      const staleVersion = (await stale.text()).trim();
      if (/^[0-9]{1,24}$/.test(staleVersion)) return staleVersion;
    }
  } catch { /* No cache version means the catalogue API will be queried without edge caching. */ }
  return null;
}

async function handleCatalogVersion(request, ctx) {
  if (request.method !== "GET") {
    return Response.json({ error: "Method not allowed" }, {
      status: 405, headers: { ...jsonHeaders, Allow: "GET, OPTIONS" }
    });
  }
  const version = await resolveCachedCatalogVersion(request.url, caches.default, ctx, "catalog");
  return Response.json({ version, cacheable: Boolean(version) }, {
    headers: { ...jsonHeaders, "X-Movies-Cache-Version": version || "uncacheable" }
  });
}

async function handleCatalog(request, ctx) {
  if (request.method !== "GET") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { ...jsonHeaders, Allow: "GET, OPTIONS" } });
  }
  const url = new URL(request.url);
  const cache = caches.default;
  const scope = catalogScope(url);
  // Every edge view shares the same global Admin revision. A publish/edit/delete
  // rotates this one pointer, making every old edge generation unreachable at once.
  // The origin API still keeps separate per-view Redis generations for warm cache hits.
  const version = await resolveCachedCatalogVersion(url, cache, ctx, "catalog");
  const cacheEnabled = Boolean(version);
  const [freshKey, staleKey] = cacheEnabled ? catalogCacheKeys(url, version, scope) : [null, null];
  const lastGoodKey = catalogLastGoodCacheKey(url, scope);
  const resilientFreshKey = catalogResilientCacheKey(url, scope);

  if (!cacheEnabled) {
    try {
      const resilientFresh = await cache.match(resilientFreshKey);
      if (resilientFresh) return withHeaders(resilientFresh, { "X-Cache": "EDGE-RESILIENT-HIT", "Cache-Control": "no-store" });
    } catch { /* Continue to the canonical database origin and last-good snapshot. */ }
  }

  if (cacheEnabled) {
    try {
      const fresh = await cache.match(freshKey);
      if (fresh) return withHeaders(fresh, { 'X-Cache': 'EDGE-HIT', 'X-Movies-Cache-Version': version, 'Cache-Control': 'no-store' });
    } catch { /* Cache API failures fall through to origin/fallback. */ }
  }

  let stale = null;
  if (cacheEnabled) {
    try { stale = await cache.match(staleKey); } catch { /* Continue to the canonical database origin. */ }
  }

  const originUrl = new URL(CATALOG_ORIGIN);
  originUrl.search = url.search;
  try {
    const origin = await fetch(originUrl.toString(), {
      headers: { Accept: "application/json", "Cache-Control": "no-cache", Pragma: "no-cache" },
      signal: AbortSignal.timeout(7000)
    });
    if (origin.ok) {
      const body = await origin.text();
      let parsed;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      if (isPublishedCatalogPayload(parsed)) {
        const source = "database";
        const response = cacheEnabled
          ? await cacheCatalogResponse(cache, freshKey, staleKey, lastGoodKey, JSON.stringify(parsed), source, ctx)
          : await cacheResilientCatalogResponse(cache, resilientFreshKey, lastGoodKey, JSON.stringify(parsed), ctx);
        const headers = new Headers(response.headers);
        const originCache = origin.headers.get("X-Cache");
        if (originCache) headers.set("X-Origin-Cache", originCache);
        if (version) headers.set("X-Movies-Cache-Version", version);
        return new Response(response.body, { status: response.status, headers });
      }
    }
  } catch (error) {
    console.error("catalog-origin-failed", String(error?.name || "Error"));
  }

  if (stale) return withHeaders(stale, { "X-Cache": "EDGE-STALE", "Warning": '110 - "Response is stale"', "Cache-Control": "no-store" });

  try {
    const lastGood = await cache.match(lastGoodKey);
    if (lastGood) return withHeaders(lastGood, { "X-Cache": "EDGE-LAST-GOOD", "Warning": '110 - "Serving previous database catalogue snapshot"', "Cache-Control": "no-store" });
  } catch { /* Fail closed rather than searching public Archive.org listings. */ }

  // Archive.org is a video-file origin, not a public catalogue source. When the
  // Admin-published database cannot answer, return an empty service error instead.
  return Response.json(
    { error: "Published catalogue temporarily unavailable", movies: [], total: 0, source: "unavailable" },
    { status: 503, headers: { ...jsonHeaders, "Retry-After": "30", "X-Cache": "UNAVAILABLE" } }
  );
}

function safeDownloadName(requestedTitle, finalUrl, contentType) {
  const pathName = decodeURIComponent(new URL(finalUrl).pathname.split("/").pop() || "");
  const pathExtension = pathName.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase();
  const mimeExtensions = {
    "video/mp4": "mp4", "video/x-matroska": "mkv", "video/webm": "webm",
    "video/quicktime": "mov", "video/x-msvideo": "avi", "video/mpeg": "mpg", "video/ogg": "ogv"
  };
  const extension = pathExtension || mimeExtensions[(contentType || "").split(";")[0].trim().toLowerCase()] || "mp4";
  const title = (requestedTitle || "Reelbox Movie")
    .normalize("NFKC")
    .replace(/[\\\x2f?%*:|"<>]/g, " ")
    .split("")
    .filter(char => { const code = char.charCodeAt(0); return code >= 32 && code !== 127; })
    .join("")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 120) || "Reelbox Movie";
  const base = title.replace(new RegExp("\\." + extension + "$", "i"), "").trim() || "Reelbox Movie";
  const filename = base + "." + extension;
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, char =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase()
  );
  return "attachment; filename=\"" + asciiFallback + "\"; filename*=UTF-8''" + encoded;
}


const SAFE_MOVIE_DOWNLOAD_ID = /^\d{1,18}$/;
const SAFE_ARCHIVE_IDENTIFIER = /^[a-zA-Z0-9._-]{1,200}$/;
const DOWNLOADABLE_VIDEO_FILE = /\.(?:mp4|m4v|mpeg4)$/i;

/**
 * Resolve a download only from a published database movie record.
 * The browser supplies the movie id + episode index, never an Archive.org URL.
 */
export function resolvePublishedMovieDownload(movie, episodeIndex = 0, requestedFileName = "") {
  if (!movie || typeof movie !== "object" || Array.isArray(movie) ||
      !SAFE_MOVIE_DOWNLOAD_ID.test(String(movie.id ?? "")) ||
      !Number.isInteger(episodeIndex) || episodeIndex < 0 || episodeIndex > 39) return null;

  let entries = movie.movie_links;
  if (typeof entries === "string") {
    try { entries = JSON.parse(entries); } catch { entries = []; }
  }
  if (typeof entries === "string" && entries.trim()) entries = [entries.trim()];
  if (!Array.isArray(entries) || entries.length > 40) entries = [];
  if (!entries.length && typeof movie.movie_link === "string" && movie.movie_link.trim()) {
    entries = [{ url: movie.movie_link.trim() }];
  }
  if (episodeIndex >= entries.length) return null;

  const entry = entries[episodeIndex];
  const rawUrl = typeof entry === "string"
    ? entry
    : entry && typeof entry === "object" && !Array.isArray(entry)
      ? entry.url ?? entry.link ?? entry.movie_link
      : "";
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 2000) return null;

  let target;
  try { target = new URL(rawUrl.trim()); } catch { return null; }
  if (!isAllowedArchiveUrl(target)) return null;

  const parts = target.pathname.split("/").filter(Boolean);
  if (!["download", "details", "embed"].includes(parts[0]) ||
      !SAFE_ARCHIVE_IDENTIFIER.test(parts[1] || "")) return null;

  let fileName = typeof requestedFileName === "string" ? requestedFileName : "";
  if (fileName) {
    const fileParts = fileName.split("/");
    if (fileName.length > 500 || fileName.startsWith("/") ||
        fileParts.some(part => !part || part === "." || part === ".." || part.includes(String.fromCharCode(92)) ||
          [...part].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) return null;
  } else if (parts[0] === "download" && parts.length >= 3) {
    fileName = parts.slice(2).join("/");
  }
  if (!fileName || !DOWNLOADABLE_VIDEO_FILE.test(fileName)) return null;

  const downloadTarget = new URL("https://archive.org/download/" +
    encodeURIComponent(parts[1]) + "/" + fileName.split("/").map(part => encodeURIComponent(part)).join("/"));
  const rawMovieName = typeof movie.movie_name === "string" ? movie.movie_name.trim().slice(0, 180) : "ReelBox Movie";
  const rawEpisodeName = entry && typeof entry === "object" && !Array.isArray(entry) &&
    typeof entry.title === "string" ? entry.title.trim().slice(0, 100) : "";
  const fileStem = fileName.split("/").pop().replace(/(?:\.ia)?\.(?:mp4|m4v|mpeg4)$/i, "").replace(/[._]+/g, " ").trim();
  const title = requestedFileName && fileStem
    ? rawMovieName + " - " + fileStem
    : entries.length > 1 && rawEpisodeName && !/^episode\s+\d+$/i.test(rawEpisodeName)
      ? rawMovieName + " - " + rawEpisodeName
      : entries.length > 1
        ? rawMovieName + " - Episode " + (episodeIndex + 1)
        : rawMovieName;
  downloadTarget.searchParams.set("download", "1");
  return { target: downloadTarget, title };
}


const MAX_REDIRECTS = 3;
const MEDIA_MAX_TTL_SECONDS = 24 * 60 * 60;
const MEDIA_RANGE_CACHE_TTL = 600;
const MEDIA_RANGE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const MEDIA_HEADER_TIMEOUT_MS = 10_000;
const MEDIA_ALLOWED_EXTENSION = /\.(?:mp4|m4v|mpeg4)$/i;

let mediaKeysPromise;
let mediaKeysSecret;

function mediaAllowedOrigins(env) {
  return String(env.MEDIA_ALLOWED_ORIGINS || 'https://reelboxe.vercel.app')
    .split(',')
    .map(value => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

function mediaOriginAllowed(request, env) {
  const allowlist = mediaAllowedOrigins(env);
  const origin = request.headers.get('Origin');
  const referer = request.headers.get('Referer');

  if (origin) {
    try {
      if (!allowlist.includes(new URL(origin).origin)) return false;
    } catch {
      return false;
    }
  }

  if (referer) {
    try {
      if (!allowlist.includes(new URL(referer).origin)) return false;
    } catch {
      return false;
    }
  }

  // Non-browser download managers commonly omit these headers. A valid HMAC
  // ticket remains mandatory, so absence of Origin/Referer is not authorization.
  return true;
}

function mediaCorsHeaders(request, env) {
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match, If-Modified-Since',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition, ETag, Last-Modified, Retry-After, X-Range-Cache',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  });

  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      if (mediaAllowedOrigins(env).includes(new URL(origin).origin)) {
        headers.set('Access-Control-Allow-Origin', origin);
      }
    } catch {
      // Invalid Origin is rejected before this is used.
    }
  }
  return headers;
}

function mediaJson(request, env, body, status = 200, extra = {}) {
  const headers = mediaCorsHeaders(request, env);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(JSON.stringify(body), { status, headers });
}

function mediaResponseHeaders(upstream, request, env, payload, finalUrl, cacheStatus = null) {
  const headers = mediaCorsHeaders(request, env);
  headers.set('Vary', 'Origin, Range');
  for (const name of [
    'Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges',
    'ETag', 'Last-Modified', 'Retry-After',
  ]) {
    const value = upstream?.headers.get(name);
    if (value) headers.set(name, value);
  }

  // Never forward hop-by-hop or content-coding metadata from Archive. In
  // particular, a compressed representation cannot safely advertise its raw size.
  headers.delete('Content-Encoding');
  headers.delete('Transfer-Encoding');
  const upstreamLength = upstream?.headers.get('Content-Length') || '';
  if (/^\\d+$/.test(upstreamLength)) headers.set('Content-Length', String(Number(upstreamLength)));
  else headers.delete('Content-Length');

  const contentEncoding = (upstream?.headers.get('Content-Encoding') || 'identity').trim().toLowerCase();
  if (contentEncoding !== 'identity') headers.delete('Content-Length');

  const contentType = (upstream?.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (upstream?.ok && (!contentType || contentType === 'application/octet-stream' || contentType === 'binary/octet-stream')) {
    headers.set('Content-Type', 'video/mp4');
  }

  if (upstream?.ok) {
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Disposition', payload.mode === 'download'
      ? safeDownloadName(payload.name, finalUrl, 'video/mp4')
      : 'inline');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Cache-Control', 'private, max-age=300');
  } else {
    headers.set('Cache-Control', 'no-store');
  }

  if (cacheStatus) headers.set('X-Range-Cache', cacheStatus);
  return headers;
}

function decodeBase64Url(value, maxLength = 128) {
  if (typeof value !== 'string' || value.length < 40 || value.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, character => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function getMediaKeys(secret) {
  if (!mediaKeysPromise || mediaKeysSecret !== secret) {
    mediaKeysSecret = secret;
    mediaKeysPromise = (async () => {
      const rawSecret = new TextEncoder().encode(secret);
      const hmac = await crypto.subtle.importKey(
        'raw',
        rawSecret,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      const aesMaterial = await crypto.subtle.digest('SHA-256', rawSecret);
      const aes = await crypto.subtle.importKey(
        'raw',
        aesMaterial,
        { name: 'AES-GCM' },
        false,
        ['decrypt'],
      );
      return { hmac, aes };
    })();
  }
  return mediaKeysPromise;
}

function validSignedArchiveUrl(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || !isAllowedArchiveUrl(url) ||
      url.username || url.password || (url.port && url.port !== '443') ||
      url.search || url.hash) return false;

  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);
  const downloadIndex = parts.indexOf('download');
  const itemsIndex = parts.indexOf('items');
  const identifier = downloadIndex >= 0 && downloadIndex + 2 < parts.length ? parts[downloadIndex + 1] : itemsIndex >= 0 && itemsIndex + 2 < parts.length ? parts[itemsIndex + 1] : '';
  const fileParts = downloadIndex >= 0 && downloadIndex + 2 < parts.length ? parts.slice(downloadIndex + 2) : itemsIndex >= 0 && itemsIndex + 2 < parts.length ? parts.slice(itemsIndex + 2) : [];

  const fileName = fileParts.join('/');
  return SAFE_ARCHIVE_IDENTIFIER.test(identifier) &&
    fileParts.length > 0 &&
    !fileParts.some(part => !part || part === '.' || part === '..' || part.includes('\\')) &&
    MEDIA_ALLOWED_EXTENSION.test(fileName) &&
    (host === 'archive.org' || host.endsWith('.archive.org'));
}

async function verifyMediaTicket(request, env, expectedMode) {
  const url = new URL(request.url);
  const token = url.searchParams.get('t') || '';
  const signature = decodeBase64Url(url.searchParams.get('s') || '');
  if (!token || token.length > 4096 || !signature || !env.MEDIA_HMAC_SECRET) return null;

  let keys;
  try {
    keys = await getMediaKeys(env.MEDIA_HMAC_SECRET);
    const valid = await crypto.subtle.verify(
      'HMAC',
      keys.hmac,
      signature,
      new TextEncoder().encode(token),
    );
    if (!valid) return null;
  } catch {
    mediaKeysPromise = null;
    mediaKeysSecret = undefined;
    return null;
  }

  let payload;
  try {
    const tokenBytes = decodeBase64Url(token, 4096);
    if (!tokenBytes || tokenBytes.byteLength < 29 || tokenBytes.byteLength > 3072) return null;
    const iv = tokenBytes.subarray(0, 12);
    const ciphertextAndTag = tokenBytes.subarray(12);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      keys.aes,
      ciphertextAndTag,
    );
    payload = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    payload?.v !== 1 ||
    !/^[0-9]{1,18}$/.test(String(payload.id || '')) ||
    payload.mode !== expectedMode ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= now ||
    payload.exp > now + MEDIA_MAX_TTL_SECONDS + 60 ||
    typeof payload.name !== 'string' ||
    payload.name.length < 1 ||
    payload.name.length > 180 ||
    !validSignedArchiveUrl(payload.url)
  ) return null;

  return { payload, signature: url.searchParams.get('s') };
}

function parseSingleMediaRange(value) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };

  const first = match[1];
  const last = match[2];
  if (!first) {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    return { suffix, raw: value.trim() };
  }

  const start = Number(first);
  const end = last === '' ? null : Number(last);
  if (!Number.isSafeInteger(start) || start < 0 ||
      (end !== null && (!Number.isSafeInteger(end) || end < start))) return { invalid: true };

  const length = end === null ? null : end - start + 1;
  return { start, end, length, raw: value.trim() };
}

function isHonoredMediaRange(range, upstream) {
  const contentRange = upstream.headers.get('Content-Range') || '';
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange);
  if (!match) return false;

  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) ||
      total < 1 || start < 0 || end < start || end >= total) return false;

  const expectedStart = range.suffix !== undefined
    ? Math.max(total - range.suffix, 0)
    : range.start;
  const expectedEnd = range.suffix !== undefined
    ? total - 1
    : range.end === null
      ? total - 1
      : Math.min(range.end, total - 1);

  if (start !== expectedStart || end !== expectedEnd) return false;
  const declaredLength = upstream.headers.get('Content-Length');
  return !declaredLength || Number(declaredLength) === end - start + 1;
}

function mediaRangeCacheKey(request, range, payload) {
  const key = new URL('/__media_range_cache_v1/' + encodeURIComponent(payload.id), request.url);
  key.searchParams.set('asset', payload.url);
  key.searchParams.set('range', range.raw);
  key.searchParams.set('origin', request.headers.get('Origin') || 'none');
  return new Request(key.toString(), { method: 'GET' });
}

function canCacheMediaRange(range) {
  return Boolean(range && !range.invalid && range.start !== undefined &&
    range.end !== null && range.length > 0 && range.length <= MEDIA_RANGE_CACHE_MAX_BYTES);
}

async function fetchMediaOrigin(target, headers, method) {
  let current = new URL(target.toString());
  // Preserve Range/If-Range across redirects even if the fetch runtime mutates per-hop headers.
  const stableHeaders = new Headers(headers);

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    if (!isAllowedArchiveUrl(current)) throw new Error('Archive URL or redirect is not allowed');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Archive response header timeout'), MEDIA_HEADER_TIMEOUT_MS);
    let response;
    try {
      const requestHeaders = new Headers(stableHeaders);
      // Archive downloads must stay byte-for-byte identity encoded. A compressed
      // response can make the edge discard Content-Length after stream forwarding.
      requestHeaders.set('Accept-Encoding', 'identity');
      if (stableHeaders.has('Range')) requestHeaders.set('Range', stableHeaders.get('Range'));
      response = await fetch(current.toString(), {
        method,
        headers: requestHeaders,
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch (error) {
      clearTimeout(timer);
      controller.abort();
      throw error;
    }

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { response, finalUrl: current.toString(), controller };
    }

    const location = response.headers.get('Location');
    if (!location) return { response, finalUrl: current.toString(), controller };

    let next;
    try { next = new URL(location, current); } catch {
      controller.abort();
      throw new Error('Archive redirect URL is invalid');
    }

    try { await response.body?.cancel(); } catch {}
    controller.abort();
    if (!isAllowedArchiveUrl(next)) throw new Error('Blocked Archive redirect outside archive.org');
    current = next;
  }

  throw new Error('Archive redirect limit exceeded');
}

function streamWithIdleTimeout(body, controller, idleMs = 20_000) {
  if (!body) return null;
  const reader = body.getReader();
  let timer = null;
  let stopped = false;
  let output;
  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (stopped) return;
      stopped = true;
      controller.abort('Archive storage node stalled');
      try { reader.cancel('Archive storage node stalled').catch(() => {}); } catch {}
      try { output.error(new Error('Archive storage idle timeout')); } catch {}
    }, idleMs);
  };
  return new ReadableStream({
    start(streamController) {
      output = streamController;
      resetTimer();
    },
    async pull(streamController) {
      try {
        const result = await reader.read();
        if (stopped) return;
        if (result.done) {
          stopped = true;
          clearTimeout(timer);
          streamController.close();
          return;
        }
        resetTimer();
        streamController.enqueue(result.value);
      } catch (error) {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        streamController.error(error);
      }
    },
    async cancel(reason) {
      stopped = true;
      clearTimeout(timer);
      controller.abort(reason);
      try { await reader.cancel(reason); } catch {}
    },
  });
}

async function probeArchiveFileLength(target, headers) {
  const identityHeaders = new Headers(headers);
  identityHeaders.delete('Range');
  identityHeaders.set('Accept-Encoding', 'identity');

  try {
    const head = await fetchMediaOrigin(target, identityHeaders, 'HEAD');
    const encoding = (head.response.headers.get('Content-Encoding') || 'identity').toLowerCase();
    const length = Number(head.response.headers.get('Content-Length'));
    const headStatus = head.response.status;
    try { await head.response.body?.cancel(); } catch {}
    head.controller.abort();
    if (encoding === 'identity' && Number.isSafeInteger(length) && length > 0) return length;
    if (headStatus >= 400 && ![405, 501].includes(headStatus)) return null;
  } catch {
    // Some Archive storage nodes omit or do not support HEAD; use a one-byte range probe.
  }

  try {
    const rangeHeaders = new Headers(identityHeaders);
    rangeHeaders.set('Range', 'bytes=0-0');
    const probe = await fetchMediaOrigin(target, rangeHeaders, 'GET');
    const contentRange = probe.response.headers.get('Content-Range') || '';
    const match = /^bytes\s+0-0\/(\d+)$/i.exec(contentRange);
    try { await probe.response.body?.cancel(); } catch {}
    probe.controller.abort();
    if (match) {
      const total = Number(match[1]);
      if (Number.isSafeInteger(total) && total > 0) return total;
    }
  } catch {
    // Size discovery is best-effort; never block a valid streamed download.
  }

  return null;
}

async function handleSignedMedia(request, env, ctx, expectedMode) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    return mediaJson(request, env, { error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD, OPTIONS' });
  }

  if (request.method === 'OPTIONS') {
    if (!mediaOriginAllowed(request, env)) {
      return mediaJson(request, env, { error: 'Origin not allowed' }, 403);
    }
    return new Response(null, { status: 204, headers: mediaCorsHeaders(request, env) });
  }

  if (!mediaOriginAllowed(request, env)) {
    return mediaJson(request, env, { error: 'Origin not allowed' }, 403);
  }

  const verified = await verifyMediaTicket(request, env, expectedMode);
  if (!verified) {
    return mediaJson(request, env, { error: 'Invalid or expired media URL' }, 403);
  }

  const { payload } = verified;
  const rangeHeader = request.headers.get('Range');
  const range = parseSingleMediaRange(rangeHeader);
  if (range?.invalid) {
    return mediaJson(request, env, { error: 'Invalid or unsupported byte range' }, 400, {
      'Accept-Ranges': 'bytes',
    });
  }

  if (expectedMode === 'download' && env.DOWNLOAD_MODE === 'redirect' && request.method === 'GET') {
    const direct = new URL(payload.url);
    const parts = direct.pathname.split('/').filter(Boolean);
    const downloadIndex = parts.indexOf('download');
    const itemsIndex = parts.indexOf('items');
    const identifier = downloadIndex >= 0 ? parts[downloadIndex + 1] : parts[itemsIndex + 1];
    const fileParts = downloadIndex >= 0 ? parts.slice(downloadIndex + 2) : parts.slice(itemsIndex + 2);
    const canonical = new URL('https://archive.org/download/' +
      encodeURIComponent(identifier) + '/' + fileParts.map(encodeURIComponent).join('/'));
    canonical.searchParams.set('download', '1');
    const headers = mediaCorsHeaders(request, env);
    headers.set('Location', canonical.toString());
    headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 302, headers });
  }

  const forwarded = new Headers({ 'Accept-Encoding': 'identity' });
  for (const name of ['Range', 'If-Range', 'If-None-Match', 'If-Modified-Since']) {
    const value = request.headers.get(name);
    if (value) forwarded.set(name, value);
  }

  const cache = globalThis.caches?.default;
  const cacheKey = request.method === 'GET' && range && canCacheMediaRange(range)
    ? mediaRangeCacheKey(request, range, payload)
    : null;

  if (cacheKey && cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        const cachedStatus = Number(headers.get('X-Cached-Status') || 206);
        headers.delete('X-Cached-Status');
        headers.set('Content-Disposition', payload.mode === 'download'
          ? safeDownloadName(payload.name, payload.url, 'video/mp4')
          : 'inline');
        headers.set('Cache-Control', 'private, max-age=300');
        headers.set('X-Range-Cache', 'HIT');
        return new Response(cached.body, { status: cachedStatus, headers });
      }
    } catch {
      // Range cache is an optimization; origin passthrough must still work.
    }
  }

  // Archive storage nodes sometimes stream the full download without Content-Length. Resolve
  // the representation size first so browsers can show a determinate download progress total.
  const archiveFileLength = payload.mode === 'download' && !rangeHeader
    ? await probeArchiveFileLength(new URL(payload.url), forwarded)
    : null;

  let fetched;
  try {
    fetched = await fetchMediaOrigin(new URL(payload.url), forwarded, request.method);
  } catch (error) {
    const status = error?.name === 'AbortError' ? 504 : 502;
    return mediaJson(request, env, {
      error: status === 504 ? 'Archive storage timed out' : 'Archive storage is temporarily unavailable',
    }, status, { 'Retry-After': '5' });
  }

  const upstream = fetched.response;
  const finalUrl = fetched.finalUrl;

  if (rangeHeader && ![416, 429, 503].includes(upstream.status) &&
      !(request.headers.has('If-Range') && upstream.status === 200)) {
    const validPartial = upstream.status === 206 && isHonoredMediaRange(range, upstream);
    if (!validPartial) {
      try { await upstream.body?.cancel(); } catch {}
      fetched.controller.abort('Archive origin did not honour the requested byte range');
      console.error('archive-range-mismatch', JSON.stringify({
        requestedRange: rangeHeader,
        upstreamStatus: upstream.status,
        contentRange: upstream.headers.get('Content-Range') || '',
        contentLength: upstream.headers.get('Content-Length') || '',
        finalHost: (() => { try { return new URL(finalUrl).hostname; } catch { return 'unknown'; } })(),
      }));
      return mediaJson(request, env, {
        error: 'Archive storage did not honour the requested byte range.',
      }, 502, { 'Accept-Ranges': 'bytes', 'Retry-After': '3' });
    }
  }

  if (upstream.status === 429 || upstream.status === 503) {
    const headers = mediaResponseHeaders(upstream, request, env, payload, finalUrl);
    headers.set('Cache-Control', 'no-store');
    return new Response(request.method === 'HEAD' ? null : streamWithIdleTimeout(upstream.body, fetched.controller), {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  if (upstream.ok) {
    const contentType = (upstream.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (contentType && !['video/mp4', 'application/octet-stream', 'binary/octet-stream'].includes(contentType)) {
      try { await upstream.body?.cancel(); } catch {}
      fetched.controller.abort();
      return mediaJson(request, env, { error: 'Archive origin did not return an MP4 response' }, 502);
    }
  }

  const cacheableUpstream = cacheKey && cache && upstream.status === 206 && request.method === 'GET'
    ? upstream.clone()
    : null;
  const streamedUpstream = request.method === 'HEAD'
    ? null
    : payload.mode === 'download'
      ? upstream.body
      : streamWithIdleTimeout(upstream.body, fetched.controller);
  const responseHeaders = mediaResponseHeaders(upstream, request, env, payload, finalUrl, cacheKey ? 'MISS' : null);
  if (payload.mode === 'download' && upstream.status === 200 &&
      !responseHeaders.has('Content-Length') && archiveFileLength) {
    responseHeaders.set('Content-Length', String(archiveFileLength));
  }
  // Preserve the upstream stream directly for downloads. Wrapping it in a
  // transformed ReadableStream is unnecessary and can cause edge runtimes to
  // downgrade a known-length attachment to an indeterminate chunked response.
  const response = new Response(streamedUpstream, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });

  if (cacheKey && cacheableUpstream && upstream.status === 206 && request.method === 'GET') {
    const contentRange = upstream.headers.get('Content-Range') || '';
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const total = Number(match[3]);
      const expectedStart = range.start;
      const expectedEnd = range.end;
      if (start === expectedStart && end === expectedEnd &&
          Number.isSafeInteger(total) && total > end) {
        const cacheHeaders = new Headers(response.headers);
        cacheHeaders.set('X-Cached-Status', '206');
        cacheHeaders.set('Cache-Control', 'public, max-age=' + MEDIA_RANGE_CACHE_TTL);
        const cacheResponse = new Response(cacheableUpstream.body, {
          status: 200,
          headers: cacheHeaders,
        });
        const write = cache.put(cacheKey, cacheResponse).catch(() => {});
        try { ctx?.waitUntil(write); } catch { /* Cache write is best-effort. */ }
      }
    }
  }

  if (request.method === 'HEAD') {
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers: response.headers });
  }

  return response;
}

export async function mediaTicketCacheKey(requestUrl, range, signature) {
  return mediaRangeCacheKey(new Request(requestUrl), range, { id: 'test', url: signature });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      if (url.pathname === "/stream") return handleSignedMedia(request, env, ctx, "stream");
      if (url.pathname === "/download") return handleSignedMedia(request, env, ctx, "download");
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true, service: "archive-movie-proxy", status: "ready",
        catalogueCache: true, archiveFallback: true,
        rangeStreaming: true, signedMediaUrls: true, streamingRangeCache: true, hlsProxy: false, secureArchiveAllowlist: true
      }, { headers: jsonHeaders });
    }
    if (url.pathname === "/catalog" || url.pathname === "/catalog/version" || url.pathname === "/stream" || url.pathname === "/download" || url.pathname === "/") {
      const denied = await guardAppLock(request);
      if (denied) return denied;
    }
    if (url.pathname === "/catalog/version") return handleCatalogVersion(request, ctx);
    if (url.pathname === "/catalog") return handleCatalog(request, ctx);
    if (url.pathname === "/download") return handleSignedMedia(request, env, ctx, "download");
    if (url.pathname === "/hls") return Response.json({ error: "HLS is disabled; ReelBox streams MP4 directly from Internet Archive." }, { status: 410, headers: jsonHeaders });
    if (url.pathname === "/stream") return handleSignedMedia(request, env, ctx, "stream");
    if (url.pathname === "/") return Response.json({ ok: true, service: "archive-movie-proxy" }, { headers: jsonHeaders });

    return Response.json({ error: "Not found" }, { status: 404, headers: jsonHeaders });
  }
};
