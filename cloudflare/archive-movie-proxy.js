const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Range,If-Range,If-None-Match,If-Modified-Since",
  "Access-Control-Expose-Headers": "Content-Length,Content-Range,Accept-Ranges,ETag,Last-Modified,Content-Disposition,X-Cache,X-Data-Source,X-Origin-Cache,X-Stream-Proxy,X-Range-Cache,X-Range-Chunk-Bytes,X-Range-First-Chunk-Bytes"
};
const allowed = host => host === "archive.org" || host.endsWith(".archive.org");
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
    [freshKey, freshResponse],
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
  await scheduleCacheWrites(cache, [[freshKey, fresh], [lastGoodKey, lastGood]], ctx);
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
  let originFailure;
  try {
    const origin = await fetch(originUrl.toString(), {
      headers: { Accept: "application/json", "Cache-Control": "no-cache", Pragma: "no-cache" },
      signal: AbortSignal.timeout(7000)
    });
    if (!origin.ok) {
      originFailure = "origin-http-" + origin.status;
    } else {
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
      originFailure = "invalid-published-payload";
    }
  } catch (error) {
    const errorName = String(error?.name || "Error").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
    const errorMessage = String(error?.message || "").replace(/[^a-zA-Z0-9 _.-]/g, " ").replace(/\s+/g, "-").slice(0, 80);
    originFailure = [errorName, errorMessage].filter(Boolean).join(":") || "origin-fetch-failed";
    console.error("catalog-origin-failed", originFailure);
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
    { status: 503, headers: { ...jsonHeaders, "Retry-After": "30", "X-Cache": "UNAVAILABLE", "X-Catalog-Failure": originFailure } }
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

async function handleMovieDownload(request) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return Response.json({ error: "Method not allowed" }, {
      status: 405, headers: { ...jsonHeaders, Allow: "GET, HEAD, OPTIONS" }
    });
  }

  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  const rawEpisode = url.searchParams.get("episode") ?? "0";
  if (!SAFE_MOVIE_DOWNLOAD_ID.test(id) || !/^(?:0|[1-9]\d?)$/.test(rawEpisode)) {
    return Response.json({ error: "A valid published movie and episode are required." }, {
      status: 400, headers: jsonHeaders
    });
  }
  const episodeIndex = Number(rawEpisode);
  if (episodeIndex > 39) {
    return Response.json({ error: "The selected episode is invalid." }, { status: 400, headers: jsonHeaders });
  }

  const detailUrl = new URL(CATALOG_ORIGIN);
  detailUrl.searchParams.set("id", id);
  let detailResponse;
  try {
    detailResponse = await fetch(detailUrl.toString(), {
      headers: { Accept: "application/json", "Cache-Control": "no-cache", Pragma: "no-cache" },
      cache: "no-store",
      signal: AbortSignal.timeout(9000)
    });
  } catch {
    return Response.json({ error: "ReelBox could not verify this published video. Please retry." }, {
      status: 503, headers: { ...jsonHeaders, "Retry-After": "5" }
    });
  }
  if (!detailResponse.ok) {
    const status = detailResponse.status === 423 ? 423 : 503;
    return Response.json({ error: status === 423 ? "ReelBox is locked." : "Published video details are temporarily unavailable." }, {
      status, headers: { ...jsonHeaders, "Retry-After": "5" }
    });
  }

  let movie;
  try {
    const payload = await detailResponse.json();
    movie = payload?.movie;
  } catch { movie = null; }
  if (!movie || String(movie.id) !== id) {
    return Response.json({ error: "This published video could not be found." }, { status: 404, headers: jsonHeaders });
  }

  const requestedFileName = url.searchParams.get("file") || "";
  if (requestedFileName.length > 500) {
    return Response.json({ error: "The selected video file is invalid." }, { status: 400, headers: jsonHeaders });
  }
  const selected = resolvePublishedMovieDownload(movie, episodeIndex, requestedFileName);
  if (!selected) {
    return Response.json({ error: "A downloadable MP4 was not found for this movie or episode." }, {
      status: 404, headers: jsonHeaders
    });
  }

  const forwardedHeaders = new Headers();
  for (const name of ["Range", "If-Range", "If-None-Match", "If-Modified-Since"]) {
    const value = request.headers.get(name);
    if (value) forwardedHeaders.set(name, value);
  }

  let fetched;
  try {
    fetched = await fetchArchiveResource(selected.target, { method: request.method, headers: forwardedHeaders });
  } catch {
    return Response.json({ error: "The video download source is temporarily unavailable." }, {
      status: 502, headers: { ...jsonHeaders, "Retry-After": "10" }
    });
  }

  const upstream = fetched.response;
  if (!upstream.ok) {
    try { await upstream.body?.cancel(); } catch {}
    const status = upstream.status === 404 ? 404 : upstream.status === 416 ? 416 : 502;
    return Response.json({ error: status === 404
      ? "The published video file is no longer available."
      : "The video download could not be started. Please retry." }, {
      status, headers: jsonHeaders
    });
  }

  const responseHeaders = streamingHeaders(upstream, request);
  responseHeaders.set("Content-Type", responseHeaders.get("Content-Type") || "video/mp4");
  responseHeaders.set("Content-Disposition", safeDownloadName(
    selected.title, fetched.finalUrl, responseHeaders.get("Content-Type")
  ));
  responseHeaders.set("Cache-Control", "private, no-store");
  responseHeaders.set("Referrer-Policy", "no-referrer");
  responseHeaders.set("X-Download-Proxy", "ReelBox");
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}


const MAX_REDIRECTS = 5;
const FMP4_FIRST_CHUNK_BYTES = 1 * 1024 * 1024;
const FMP4_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;
const FMP4_RANGE_CACHE_TTL = 3600;
const FMP4_MAX_CACHEABLE_RANGE_BYTES = 32 * 1024 * 1024;
// Cache API handles cross-request persistence; this short-lived map collapses simultaneous
// misses inside one Worker isolate so a burst for the same movie/block makes one subrequest.
const inFlightFmp4Blocks = new Map();

function isAllowedArchiveUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return url.protocol === "https:" &&
      allowed(url.hostname.toLowerCase()) &&
      !url.username && !url.password &&
      (!url.port || url.port === "443");
  } catch { return false; }
}

async function fetchArchiveResource(target, init = {}) {
  let current = target instanceof URL ? new URL(target.toString()) : new URL(target);
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    if (!isAllowedArchiveUrl(current)) throw new Error("Archive URL or redirect is not allowed");
    const response = await fetch(current.toString(), { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { response, finalUrl: current.toString() };
    }
    const location = response.headers.get("Location");
    if (!location) return { response, finalUrl: current.toString() };
    const next = new URL(location, current);
    try { await response.body?.cancel(); } catch {}
    if (!isAllowedArchiveUrl(next)) throw new Error("Blocked an upstream redirect outside archive.org");
    current = next;
  }
  throw new Error("Too many upstream redirects");
}

function streamingHeaders(upstream, request, extra = {}) {
  const headers = new Headers();
  for (const name of [
    "content-type", "content-length", "content-range", "accept-ranges",
    "etag", "last-modified", "expires", "cache-control", "vary"
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Stream-Proxy", "archive-range");
  if (request.headers.has("Range") || [206, 304, 416].includes(upstream.status)) {
    headers.set("Cache-Control", "private, no-store");
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) headers.set(name, value);
  }
  return headers;
}

function parseExplicitByteRange(value) {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(String(value || "").trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === "" ? null : Number(match[2]);
  if (!Number.isSafeInteger(start) || start < 0 || (end !== null && (!Number.isSafeInteger(end) || end < start))) return null;
  if (end !== null && end - start + 1 > FMP4_MAX_CACHEABLE_RANGE_BYTES) return null;
  return { start, end };
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || "").trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || total <= end) return null;
  return { start, end, total };
}

/* global FixedLengthStream */
// Identity stream: declares an exact HTTP byte length without buffering or changing the bytes.
function withFixedLengthStream(body, length) {
  const FixedLength = typeof FixedLengthStream === "function" ? FixedLengthStream : null;
  if (!body || !FixedLength || !Number.isSafeInteger(length) || length < 0) return body;
  const fixed = new FixedLength(length);
  body.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

export async function createFmp4CacheBlock(request) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  const url = new URL(request.url);
  const raw = url.searchParams.get("url");
  if (!raw || raw.length > 8192) return new Response("Invalid Archive source", { status: 400, headers: { "Cache-Control": "no-store" } });
  let target;
  try { target = new URL(raw); } catch { return new Response("Invalid Archive source", { status: 400, headers: { "Cache-Control": "no-store" } }); }
  if (!isAllowedArchiveUrl(target)) return new Response("Archive host is not allowed", { status: 403, headers: { "Cache-Control": "no-store" } });
  const chunkStart = Number(url.searchParams.get("start"));
  if (!Number.isSafeInteger(chunkStart) || chunkStart < 0 ||
      (chunkStart !== 0 && (chunkStart < FMP4_FIRST_CHUNK_BYTES ||
        (chunkStart - FMP4_FIRST_CHUNK_BYTES) % FMP4_RANGE_CHUNK_BYTES !== 0))) {
    return new Response("Invalid aligned byte block", { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const chunkBytes = chunkStart === 0 ? FMP4_FIRST_CHUNK_BYTES : FMP4_RANGE_CHUNK_BYTES;
  const chunkEnd = chunkStart + chunkBytes - 1;
  const upstreamHeaders = new Headers({ Range: "bytes=" + chunkStart + "-" + chunkEnd, "Accept-Encoding": "identity" });
  let fetched;
  try { fetched = await fetchArchiveResource(target, { method: "GET", headers: upstreamHeaders }); } catch {
    return new Response("Archive byte block unavailable", { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  const upstream = fetched.response;
  const range = parseContentRange(upstream.headers.get("Content-Range"));
  const expectedEnd = range ? Math.min(chunkEnd, range.total - 1) : -1;
  const rawType = (upstream.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const pathIsMp4 = /\.(?:mp4|m4v|mpeg4)$/i.test(target.pathname);
  const isMp4 = rawType === "video/mp4" || (rawType === "application/octet-stream" && pathIsMp4);
  if (upstream.status !== 206 || !range || range.start !== chunkStart || range.end !== expectedEnd || !isMp4 || upstream.headers.has("Set-Cookie")) {
    try { await upstream.body?.cancel(); } catch {}
    return new Response("Archive origin did not honour the aligned MP4 byte range", { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  const headers = new Headers({
    "Content-Type": "video/mp4",
    "Content-Length": String(range.end - range.start + 1),
    "Cache-Control": "public, max-age=" + FMP4_RANGE_CACHE_TTL,
    "X-Range-Chunk-Start": String(chunkStart),
    "X-Range-Chunk-Length": String(range.end - range.start + 1),
    "X-Range-Total": String(range.total)
  });
  const etag = upstream.headers.get("ETag");
  const lastModified = upstream.headers.get("Last-Modified");
  if (etag) headers.set("ETag", etag);
  if (lastModified) headers.set("Last-Modified", lastModified);
  return new Response(upstream.body, { status: 200, headers });
}

async function fetchFmp4RangeBlock(request, target, ctx, chunkStart) {
  const blockUrl = new URL("/__fmp4_cache_block_v4", request.url);
  blockUrl.searchParams.set("url", target.toString());
  blockUrl.searchParams.set("start", String(chunkStart));
  const blockRequest = new Request(blockUrl.toString(), { method: "GET" });
  const maxLength = chunkStart === 0 ? FMP4_FIRST_CHUNK_BYTES : FMP4_RANGE_CHUNK_BYTES;
  const cache = globalThis.caches?.default;

  const readBlock = async (response, cacheStatus) => {
    if (response.status !== 200) return null;
    const total = Number(response.headers.get("X-Range-Total"));
    const length = Number(response.headers.get("X-Range-Chunk-Length") || response.headers.get("Content-Length"));
    if (!Number.isSafeInteger(total) || total <= chunkStart || !Number.isSafeInteger(length) || length < 1 || length > maxLength) {
      try { await response.body?.cancel(); } catch {}
      return null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== length) return null;
    return {
      bytes, total, chunkStart,
      contentType: response.headers.get("Content-Type") || "video/mp4",
      etag: response.headers.get("ETag"),
      lastModified: response.headers.get("Last-Modified"),
      cacheStatus
    };
  };

  // Cache in the main Worker isolate: Cache API storage on the exported WorkerEntrypoint
  // did not persist reliably on workers.dev. This path is shared with the proven catalogue cache.
  if (cache) {
    try {
      const cached = await cache.match(blockRequest);
      if (cached) {
        const block = await readBlock(cached, "HIT");
        if (block) return block;
        try { await cache.delete(blockRequest); } catch {}
      }
    } catch { /* Cache is an optimization; fetch a fresh block below. */ }
  }

  // Retry one transient cache-block/network/5xx failure without unbounded origin traffic.
  // In-flight coalescing still makes concurrent viewers share this bounded retry.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await createFmp4CacheBlock(blockRequest.clone());
    } catch {
      if (attempt === 0) continue;
      return null;
    }

    if (response.status !== 200) {
      const retryable = response.status >= 500 && response.status <= 599;
      try { await response.body?.cancel(); } catch {}
      if (retryable && attempt === 0) continue;
      return null;
    }

    try {
      const block = await readBlock(response, "MISS");
      if (!block) {
        if (attempt === 0) continue;
        return null;
      }
      if (cache) {
        // Cache storage is optional: a synchronous Cache API/ExecutionContext error must
        // never discard bytes that were already fetched successfully from Archive.org.
        try {
          const cacheResponse = new Response(block.bytes, { status: 200, headers: response.headers });
          const write = Promise.resolve(cache.put(blockRequest, cacheResponse)).catch(() => {});
          if (ctx?.waitUntil) {
            try { ctx.waitUntil(write); } catch { /* Keep the verified block for this response. */ }
          } else {
            await write;
          }
        } catch { /* Cache write failure is a miss, not a playback failure. */ }
      }
      return block;
    } catch {
      try { await response.body?.cancel(); } catch {}
      if (attempt === 0) continue;
      return null;
    }
  }
  return null;
}

async function loadFmp4RangeBlock(request, target, ctx, chunkStart) {
  const key = target.toString() + "|" + chunkStart;
  const existing = inFlightFmp4Blocks.get(key);
  if (existing) return existing;

  const pending = fetchFmp4RangeBlock(request, target, ctx, chunkStart);
  inFlightFmp4Blocks.set(key, pending);
  try {
    return await pending;
  } finally {
    if (inFlightFmp4Blocks.get(key) === pending) inFlightFmp4Blocks.delete(key);
  }
}

function fmp4RangeBody(request, target, ctx, firstBlock, start, end) {
  let cursor = start;
  let nextBlock = firstBlock;
  return new ReadableStream({
    async pull(controller) {
      try {
        if (cursor > end) { controller.close(); return; }
        const chunkStart = cursor < FMP4_FIRST_CHUNK_BYTES
          ? 0
          : FMP4_FIRST_CHUNK_BYTES + Math.floor((cursor - FMP4_FIRST_CHUNK_BYTES) / FMP4_RANGE_CHUNK_BYTES) * FMP4_RANGE_CHUNK_BYTES;
        const block = nextBlock && nextBlock.chunkStart === chunkStart
          ? nextBlock
          : await loadFmp4RangeBlock(request, target, ctx, chunkStart);
        nextBlock = null;
        if (!block || !block.bytes) throw new Error("Archive.org could not provide a complete aligned fMP4 byte block");
        const offset = cursor - chunkStart;
        if (offset < 0 || offset >= block.bytes.byteLength) throw new Error("fMP4 chunk offset is outside the cached block");
        const count = Math.min(end - cursor + 1, block.bytes.byteLength - offset);
        if (count < 1) throw new Error("fMP4 chunk returned no requested bytes");
        controller.enqueue(block.bytes.subarray(offset, offset + count));
        cursor += count;
        if (cursor > end) controller.close();
      } catch (error) { controller.error(error); }
    }
  });
}

async function handleFmp4Range(request, target, ctx) {
  if (request.method !== "GET" || request.headers.has("If-Range") ||
      request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since")) return null;

  const requested = parseExplicitByteRange(request.headers.get("Range"));
  if (!requested || new URL(request.url).searchParams.get("download") === "1") return null;

  const firstChunkStart = requested.start < FMP4_FIRST_CHUNK_BYTES
    ? 0
    : FMP4_FIRST_CHUNK_BYTES + Math.floor((requested.start - FMP4_FIRST_CHUNK_BYTES) / FMP4_RANGE_CHUNK_BYTES) * FMP4_RANGE_CHUNK_BYTES;
  const firstBlock = await loadFmp4RangeBlock(request, target, ctx, firstChunkStart);
  if (!firstBlock) return null;

  if (firstBlock.passthrough) {
    const upstream = firstBlock.passthrough;
    const headers = streamingHeaders(upstream, request);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  }

  const total = firstBlock.total;
  if (requested.start >= total) {
    return new Response(null, {
      status: 416,
      headers: {
        ...cors,
        "Accept-Ranges": "bytes",
        "Content-Range": "bytes */" + total,
        "Content-Length": "0",
        "Cache-Control": "private, no-store",
        "X-Stream-Proxy": "fmp4-range-cache"
      }
    });
  }

  // For open-ended browser ranges, advertise the full remaining representation.
  // The response body still pulls aligned 8 MiB blocks on demand and streams them.
  const end = requested.end === null ? total - 1 : Math.min(requested.end, total - 1);
  const responseHeaders = new Headers({
    ...cors,
    "Content-Type": "video/mp4",
    "Content-Length": String(end - requested.start + 1),
    "Content-Range": "bytes " + requested.start + "-" + end + "/" + total,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Stream-Proxy": "fmp4-range-cache",
    "X-Range-Cache": firstBlock.cacheStatus || "HIT",
    "X-Range-Chunk-Bytes": String(FMP4_RANGE_CHUNK_BYTES),
    "X-Range-First-Chunk-Bytes": String(FMP4_FIRST_CHUNK_BYTES)
  });
  if (firstBlock.etag) responseHeaders.set("ETag", firstBlock.etag);
  if (firstBlock.lastModified) responseHeaders.set("Last-Modified", firstBlock.lastModified);

  const responseLength = end - requested.start + 1;
  const body = fmp4RangeBody(request, target, ctx, firstBlock, requested.start, end);
  // Keep FixedLengthStream for bounded ranges only. Large open-ended browser requests
  // can span multi-gigabyte files; a plain backpressure-aware stream with Content-Range
  // avoids imposing a giant fixed-length transform on the entire playback session.
  // HTTP/2 carries the stream length naturally, while Content-Range remains authoritative.
  const responseBody = responseLength <= FMP4_MAX_CACHEABLE_RANGE_BYTES
    ? withFixedLengthStream(body, responseLength)
    : body;
  if (responseLength > FMP4_MAX_CACHEABLE_RANGE_BYTES) responseHeaders.delete("Content-Length");
  return new Response(responseBody, {
    status: 206,
    headers: responseHeaders
  });
}

async function handleStreamProxy(request, ctx) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return Response.json({ error: "Method not allowed" }, {
      status: 405, headers: { ...jsonHeaders, Allow: "GET, HEAD, OPTIONS" }
    });
  }
  const url = new URL(request.url);
  const raw = url.searchParams.get("url");
  if (!raw || raw.length > 8192) {
    return Response.json({ error: "Provide ?url=https://archive.org/download/..." }, {
      status: 400, headers: jsonHeaders
    });
  }
  let target;
  try { target = new URL(raw); } catch {
    return Response.json({ error: "Invalid URL" }, { status: 400, headers: jsonHeaders });
  }
  if (!isAllowedArchiveUrl(target)) {
    return Response.json({ error: "Only HTTPS Internet Archive hosts are allowed" }, {
      status: 403, headers: jsonHeaders
    });
  }
  // Exact client ranges are served from a 1 MiB startup block, then aligned 8 MiB edge-cache blocks.
  try {
    const cachedRange = await handleFmp4Range(request, target, ctx);
    if (cachedRange) return cachedRange;
  } catch { /* Cache optimization must not block direct Range passthrough. */ }
  const headers = new Headers();
  for (const name of ["Range", "If-Range", "If-None-Match", "If-Modified-Since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  let fetched;
  try {
    fetched = await fetchArchiveResource(target, { method: request.method, headers });
  } catch {
    return Response.json({ error: "Archive stream could not be reached safely" }, {
      status: 502, headers: { ...jsonHeaders, "X-Stream-Error": "upstream" }
    });
  }
  const upstream = fetched.response;
  const responseHeaders = streamingHeaders(upstream, request);
  if (url.searchParams.get("download") === "1" && upstream.ok) {
    responseHeaders.set("Content-Disposition", safeDownloadName(
      url.searchParams.get("filename"), fetched.finalUrl, responseHeaders.get("Content-Type")
    ));
    responseHeaders.set("Cache-Control", "private, no-store");
  } else if (!request.headers.has("Range") && upstream.status === 200) {
    responseHeaders.set("Cache-Control", upstream.headers.get("Cache-Control") || "public, max-age=300");
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status, statusText: upstream.statusText, headers: responseHeaders
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true, service: "archive-movie-proxy", status: "ready",
        catalogueCache: true, archiveFallback: true,
        rangeStreaming: true, fmp4RangeCache: true, rangeChunkBytes: FMP4_RANGE_CHUNK_BYTES, hlsProxy: false, secureArchiveAllowlist: true
      }, { headers: jsonHeaders });
    }
    if (url.pathname === "/catalog" || url.pathname === "/catalog/version" || url.pathname === "/stream" || url.pathname === "/download" || url.pathname === "/") {
      const denied = await guardAppLock(request);
      if (denied) return denied;
    }
    if (url.pathname === "/catalog/version") return handleCatalogVersion(request, ctx);
    if (url.pathname === "/catalog") return handleCatalog(request, ctx);
    if (url.pathname === "/download") return handleMovieDownload(request);
    if (url.pathname === "/hls") return Response.json({ error: "HLS is disabled; ReelBox streams MP4 directly from Internet Archive." }, { status: 410, headers: jsonHeaders });
    if (url.pathname === "/stream" || url.pathname === "/") return handleStreamProxy(request, ctx);

    return Response.json({ error: "Not found" }, { status: 404, headers: jsonHeaders });
  }
};