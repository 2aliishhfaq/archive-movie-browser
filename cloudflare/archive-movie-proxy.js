const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Range,If-Range,If-None-Match,If-Modified-Since",
  "Access-Control-Expose-Headers": "Content-Length,Content-Range,Accept-Ranges,ETag,Last-Modified,Content-Disposition,X-Cache,X-Data-Source,X-Origin-Cache,X-Stream-Proxy,X-Range-Cache,X-Range-Chunk-Bytes,X-Range-First-Chunk-Bytes"
};
const allowed = host => host === "archive.org" || host.endsWith(".archive.org");
const jsonHeaders = { ...cors, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };


// Anonymous public routes are rate-limited by trusted client IP. Cloudflare's binding
// is approximate and local to each edge location; it protects against bursts and abuse.
const RATE_LIMITS = {
  stream: { binding: "STREAM_LIMITER", limit: 300 },
  hls: { binding: "HLS_LIMITER", limit: 600 },
  catalog: { binding: "CATALOG_LIMITER", limit: 30 }
};

async function enforceRateLimit(request, env, scope) {
  const config = RATE_LIMITS[scope];
  const limiter = env?.[config.binding];
  if (!limiter || typeof limiter.limit !== "function") {
    return Response.json({ error: "Rate protection is temporarily unavailable" }, {
      status: 503,
      headers: { ...jsonHeaders, "Retry-After": "30", "X-RateLimit-Status": "unavailable" }
    });
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const url = new URL(request.url);
  const delta = scope === "catalog" && (url.searchParams.get("q") || "").trim() ? 5 : 1;
  try {
    const { success } = await limiter.limit({ key: ip, delta });
    if (!success) {
      return Response.json({ error: "Too many requests. Please wait before trying again." }, {
        status: 429,
        headers: { ...jsonHeaders, "Retry-After": "60", "X-RateLimit-Limit": String(config.limit), "X-RateLimit-Status": "limited" }
      });
    }
    return null;
  } catch {
    return Response.json({ error: "Rate protection is temporarily unavailable" }, {
      status: 503,
      headers: { ...jsonHeaders, "Retry-After": "30", "X-RateLimit-Status": "unavailable" }
    });
  }
}
const CATALOG_ORIGIN = "https://reelboxe.vercel.app/api/movies";
// A manual sync advances the catalogue version. Cache the tiny version pointer at the edge
// for 15 seconds so routine catalogue requests do not hit Redis on every page view.
const CATALOG_VERSION_TTL = 15;
const CATALOG_VERSION_STALE_TTL = 31_536_000;
const CATALOG_TTL = 31_536_000;
const FALLBACK_TTL = 300;

function withHeaders(response, extra = {}) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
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
  fresh.pathname = "/__edge_cache/v6/catalog/" + encodeURIComponent(scope) + "/" + encodeURIComponent(version) + "/fresh";
  fresh.search = request.search;
  const stale = new URL(request.origin);
  stale.pathname = "/__edge_cache/v6/catalog/" + encodeURIComponent(scope) + "/" + encodeURIComponent(version) + "/stale";
  stale.search = request.search;
  return [new Request(fresh.toString()), new Request(stale.toString())];
}

export function catalogVersionCacheKeys(requestUrl, scope = "home") {
  const request = new URL(requestUrl);
  const fresh = new URL(request.origin);
  fresh.pathname = "/__edge_cache/v6/catalog-version/" + encodeURIComponent(scope) + "/fresh";
  const stale = new URL(request.origin);
  stale.pathname = "/__edge_cache/v6/catalog-version/" + encodeURIComponent(scope) + "/stale";
  return [new Request(fresh.toString()), new Request(stale.toString())];
}

export function catalogFallbackCacheKey(requestUrl, version, scope = "home") {
  const request = new URL(requestUrl);
  const fallback = new URL(request.origin);
  fallback.pathname = "/__edge_cache/v6/catalog/" + encodeURIComponent(scope) + "/" + encodeURIComponent(version) + "/fallback";
  fallback.search = request.search;
  return new Request(fallback.toString());
}

export function catalogLastGoodCacheKey(requestUrl, scope = "home") {
  const request = new URL(requestUrl);
  const lastGood = new URL(request.origin);
  lastGood.pathname = "/__edge_cache/v6/catalog/" + encodeURIComponent(scope) + "/last-good";
  lastGood.search = request.search;
  return new Request(lastGood.toString());
}

function archiveVideoFile(files = []) {
  return files
    .filter(file => file && typeof file.name === "string" && file.name.length < 500)
    .map(file => {
      const name = file.name.toLowerCase();
      const extension = name.split(".").pop();
      const format = String(file.format || "").toLowerCase();
      let score = 0;
      if (["mp4", "m4v", "mpeg4"].includes(extension)) {
        score = 1000;
        if (name.endsWith(".ia.mp4")) score += 240;
        else if (format.includes("h.264") || format.includes("h264")) score += 150;
        else if (/_512kb\\.mp4$/.test(name)) score += 80;
        if (file.source && file.source !== "original") score += 10;
      } else if (extension === "webm") score = 760;
      else if (extension === "ogv" || extension === "ogg") score = 620;
      return { file, score, size: Number(file.size || 0) };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || b.size - a.size)[0]?.file || null;
}

function archiveDownloadUrl(identifier, filename) {
  return "https://archive.org/download/" + encodeURIComponent(identifier) + "/" +
    filename.split("/").map(encodeURIComponent).join("/");
}

async function mapArchiveDoc(doc, resolveVideoFile) {
  const identifier = String(doc.identifier || "").trim();
  if (!/^[a-zA-Z0-9._-]{1,200}$/.test(identifier)) return null;
  let movieLink = "https://archive.org/details/" + encodeURIComponent(identifier);
  if (resolveVideoFile) {
    try {
      const metadataResponse = await fetch("https://archive.org/metadata/" + encodeURIComponent(identifier), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(6000)
      });
      if (metadataResponse.ok) {
        const metadata = await metadataResponse.json();
        const file = archiveVideoFile(metadata.files);
        if (file) movieLink = archiveDownloadUrl(identifier, file.name);
      }
    } catch { /* The Archive.org details embed remains playable if file metadata is unavailable. */ }
  }
  return {
    id: "archive-" + identifier,
    movie_name: String(doc.title || identifier).trim().slice(0, 240),
    category: "Archive.org",
    poster: "https://archive.org/services/img/" + encodeURIComponent(identifier),
    movie_link: movieLink,
    direct_archive: movieLink.includes("/details/")
  };
}
async function archiveCatalogFallback(url) {
  const params = url.searchParams;
  if (params.get("categories") === "1") {
    return { categories: ["Archive.org"] };
  }
  const limit = Math.min(24, Math.max(1, Number.parseInt(params.get("limit") || "24", 10) || 24));
  const offset = Math.max(0, Number.parseInt(params.get("offset") || "0", 10) || 0);
  const query = String(params.get("q") || "").trim().slice(0, 100)
    .replace(/["\x5b\x5d{}:*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const searchUrl = new URL("https://archive.org/advancedsearch.php");
  searchUrl.searchParams.set("q", query ? "mediatype:movies AND (" + query + ")" : "mediatype:movies");
  searchUrl.searchParams.append("fl[]", "identifier");
  searchUrl.searchParams.append("fl[]", "title");
  searchUrl.searchParams.set("rows", String(limit));
  searchUrl.searchParams.set("page", String(Math.floor(offset / limit) + 1));
  searchUrl.searchParams.set("output", "json");
  searchUrl.searchParams.append("sort[]", "downloads desc");

  const searchResponse = await fetch(searchUrl.toString(), {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(9000)
  });
  if (!searchResponse.ok) throw new Error("Archive.org search HTTP " + searchResponse.status);
  const searchData = await searchResponse.json();
  const docs = searchData?.response?.docs || [];
  const movies = [];
  // Resolve direct video file URLs for only two results to stay within the Worker CPU budget.
  for (let index = 0; index < docs.length; index += 4) {
    const batch = await Promise.all(docs.slice(index, index + 4).map((doc, batchIndex) => mapArchiveDoc(doc, index + batchIndex < 2)));
    movies.push(...batch.filter(Boolean));
  }
  return {
    movies,
    total: Number(searchData?.response?.numFound || movies.length),
    limit,
    offset,
    source: "archive.org"
  };
}

async function cacheCatalogResponse(cache, freshKey, staleKey, lastGoodKey, body, source, ttl, ctx) {
  const baseHeaders = new Headers({
    ...cors,
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Data-Source": source
  });
  const cachedResponse = new Response(body, {
    status: 200,
    headers: new Headers([...baseHeaders, ["Cache-Control", "public, max-age=" + ttl]])
  });
  ctx.waitUntil(Promise.all([
    cache.put(freshKey, cachedResponse.clone()),
    cache.put(staleKey, cachedResponse.clone()),
    cache.put(lastGoodKey, cachedResponse.clone())
  ]).catch(() => {}));
  return withHeaders(cachedResponse, { "X-Cache": "EDGE-MISS", "Cache-Control": "no-store" });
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

export async function resolveCachedCatalogVersion(requestUrl, cache, ctx) {
  const scope = catalogScope(new URL(requestUrl));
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
    const writes = Promise.all([
      cache.put(freshKey, fresh),
      cache.put(staleKey, stale)
    ]).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(writes);
    else await writes;
    return version;
  }

  try {
    const stale = await cache.match(staleKey);
    if (stale) {
      const staleVersion = (await stale.text()).trim();
      if (/^[0-9]{1,24}$/.test(staleVersion)) return staleVersion;
    }
  } catch { /* Without a known version, the live Archive.org fallback remains available. */ }
  return null;
}

// Collapse simultaneous catalogue cache misses into one Vercel request per Worker isolate.
export function createCatalogOriginLoader(fetchImpl = (...args) => fetch(...args)) {
  const inFlight = new Map();
  return async function loadCatalogOrigin(originKey) {
    let pending = inFlight.get(originKey);
    if (!pending) {
      pending = (async () => {
        try {
          const origin = await fetchImpl(originKey, {
            headers: { Accept: "application/json", "Cache-Control": "no-cache", Pragma: "no-cache" },
            signal: AbortSignal.timeout(7000)
          });
          if (!origin.ok) return null;
          const body = await origin.text();
          let parsed;
          try { parsed = JSON.parse(body); } catch { parsed = null; }
          if (!parsed || typeof parsed !== "object") return null;
          return { body: JSON.stringify(parsed), originCache: origin.headers.get("X-Cache") };
        } catch {
          return null;
        }
      })();
      inFlight.set(originKey, pending);
      pending.finally(() => {
        if (inFlight.get(originKey) === pending) inFlight.delete(originKey);
      }).catch(() => {});
    }
    return pending;
  };
}
const loadCatalogOrigin = createCatalogOriginLoader();

async function handleCatalog(request, ctx) {
  if (request.method !== "GET") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { ...jsonHeaders, Allow: "GET, OPTIONS" } });
  }
  const url = new URL(request.url);
  const cache = caches.default;
  const scope = catalogScope(url);
  const version = await resolveCachedCatalogVersion(url, cache, ctx);
  const cacheEnabled = Boolean(version);
  const [freshKey, staleKey] = cacheEnabled ? catalogCacheKeys(url, version, scope) : [null, null];
  const fallbackKey = cacheEnabled ? catalogFallbackCacheKey(url, version, scope) : null;
  const lastGoodKey = cacheEnabled ? new Request(new URL("/__edge_cache/v6/catalog/" + encodeURIComponent(scope) + "/last-good" + url.search, url.origin)) : null;
  // Search results are generation-invalidated on admin writes too, so they can share the long cache TTL.
  const cacheTtl = CATALOG_TTL;

  if (cacheEnabled) {
    try {
      const fresh = await cache.match(freshKey);
      if (fresh) return withHeaders(fresh, { 'X-Cache': 'EDGE-HIT', 'X-Movies-Cache-Version': version, 'Cache-Control': 'no-store' });
    } catch { /* Cache API failures fall through to origin/fallback. */ }
  }

  let stale = null;
  if (cacheEnabled) {
    try { stale = await cache.match(staleKey); } catch { /* The Archive.org fallback still works without cache. */ }
  }

  const originUrl = new URL(CATALOG_ORIGIN);
  originUrl.search = url.search;
  const originResult = await loadCatalogOrigin(originUrl.toString());
  if (originResult) {
    const source = "database";
    const response = cacheEnabled
      ? await cacheCatalogResponse(cache, freshKey, staleKey, lastGoodKey, originResult.body, source, cacheTtl, ctx)
      : withHeaders(new Response(originResult.body, { status: 200, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } }), { "X-Cache": "BYPASS-NO-VERSION" });
    const headers = new Headers(response.headers);
    if (originResult.originCache) headers.set("X-Origin-Cache", originResult.originCache);
    if (version) headers.set("X-Movies-Cache-Version", version);
    return new Response(response.body, { status: response.status, headers });
  }

  if (stale) return withHeaders(stale, { "X-Cache": "EDGE-STALE", "Warning": '110 - "Response is stale"', "Cache-Control": "no-store" });

  if (cacheEnabled) {
    try {
      const lastGood = await cache.match(lastGoodKey);
      if (lastGood) return withHeaders(lastGood, { "X-Cache": "EDGE-LAST-GOOD", "Warning": '110 - "Serving previous catalogue snapshot"', "Cache-Control": "no-store" });
    } catch { /* Continue to the separately cached Archive.org fallback. */ }
  }

  // Archive.org is an outage fallback, never the canonical catalogue. Keep it in a
  // separate short-lived key so a temporary database outage cannot poison the year-long cache.
  if (cacheEnabled) {
    try {
      const fallback = await cache.match(fallbackKey);
      if (fallback) return withHeaders(fallback, {
        "X-Cache": "ARCHIVE-FALLBACK-HIT",
        "X-Movies-Cache-Version": version,
        "Cache-Control": "no-store"
      });
    } catch { /* Continue to the live Archive.org fallback. */ }
  }

  try {
    const archiveData = await archiveCatalogFallback(url);
    const body = JSON.stringify(archiveData);
    if (cacheEnabled) {
      const fallbackResponse = new Response(body, {
        status: 200,
        headers: {
          ...cors,
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "X-Data-Source": "archive.org",
          "Cache-Control": "public, max-age=" + FALLBACK_TTL
        }
      });
      ctx.waitUntil(cache.put(fallbackKey, fallbackResponse.clone()).catch(() => {}));
      return withHeaders(fallbackResponse, {
        "X-Cache": "ARCHIVE-FALLBACK",
        "X-Movies-Cache-Version": version,
        "Cache-Control": "no-store"
      });
    }
    return new Response(body, {
      status: 200,
      headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Cache": "BYPASS-NO-VERSION" }
    });
  } catch {
    return Response.json(
      { error: "Catalogue temporarily unavailable", movies: [], total: 0, source: "unavailable" },
      { status: 503, headers: { ...jsonHeaders, "Retry-After": "30", "X-Cache": "UNAVAILABLE" } }
    );
  }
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


const MAX_HLS_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const HLS_SEGMENT_TTL = 3600;
const HLS_PLAYLIST_TTL = 60;

function isAllowedArchiveUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return url.protocol === "https:" &&
      allowed(url.hostname.toLowerCase()) &&
      !url.username && !url.password &&
      (!url.port || url.port === "443");
  } catch { return false; }
}

export const ARCHIVE_RESPONSE_HEADER_TIMEOUT_MS = 12_000;

async function fetchWithHeaderTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const callerSignal = init.signal;
  const relayAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) relayAbort();
  else callerSignal?.addEventListener("abort", relayAbort, { once: true });

  // This deadline ends as soon as response headers arrive. The body is deliberately
  // not time-limited: a slow but progressing movie stream must not be aborted mid-film.
  const timeoutId = setTimeout(
    () => controller.abort(new Error("Archive response headers timed out")),
    timeoutMs
  );
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener("abort", relayAbort);
  }
}

function isRetryableArchiveStatus(status) {
  return status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
}

export async function fetchArchiveResource(target, init = {}, options = {}) {
  let current = target instanceof URL ? new URL(target.toString()) : new URL(target);
  // Keep an immutable snapshot: Workers fetch implementations may mutate a Headers
  // object while following/processing a redirect. Recreate headers for every hop so
  // MP4 Range and conditional request headers reach the final Archive storage node.
  const stableHeaders = new Headers(init.headers || {});
  const maxAttempts = Math.max(1, Math.min(2, Number(options.maxAttempts) || 2));
  const headerTimeoutMs = Math.max(1, Number(options.headerTimeoutMs) || ARCHIVE_RESPONSE_HEADER_TIMEOUT_MS);

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    if (!isAllowedArchiveUrl(current)) throw new Error("Archive URL or redirect is not allowed");
    let response = null;
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const requestHeaders = new Headers(stableHeaders);
      if (requestHeaders.has("Range")) {
        requestHeaders.set("Range", requestHeaders.get("Range"));
        if (!requestHeaders.has("Accept-Encoding")) requestHeaders.set("Accept-Encoding", "identity");
      }
      try {
        response = await fetchWithHeaderTimeout(current.toString(), {
          ...init,
          headers: requestHeaders,
          redirect: "manual",
          cache: "no-store"
        }, headerTimeoutMs);
      } catch (error) {
        lastError = error;
        if (attempt + 1 >= maxAttempts) throw error;
        continue;
      }

      if (isRetryableArchiveStatus(response.status) && attempt + 1 < maxAttempts) {
        try { await response.body?.cancel(); } catch {}
        response = null;
        continue;
      }
      break;
    }

    if (!response) throw lastError || new Error("Archive origin did not return response headers");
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
  if (request.headers.has("Range") && !headers.has("Accept-Ranges") && [206, 416].includes(upstream.status)) {
    headers.set("Accept-Ranges", "bytes");
  }
  if (upstream.status === 416 && !headers.has("Content-Length")) headers.set("Content-Length", "0");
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

async function readBoundedText(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("HLS playlist exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function hlsResourceUrl(requestUrl, targetUrl) {
  const proxy = new URL("/hls", requestUrl);
  proxy.searchParams.set("url", targetUrl.toString());
  return proxy.toString();
}

function rewriteHlsPlaylist(text, playlistUrl, requestUrl) {
  const rewrite = rawUri => {
    if (!rawUri || /^(?:data:|skd:|urn:)/i.test(rawUri)) return rawUri;
    try {
      const resolved = new URL(rawUri, playlistUrl);
      return isAllowedArchiveUrl(resolved) ? hlsResourceUrl(requestUrl, resolved) : rawUri;
    } catch { return rawUri; }
  };
  return text.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/gi, (_match, uri) => 'URI="' + rewrite(uri) + '"');
    }
    return rewrite(trimmed);
  }).join("\n");
}

function isHlsPlaylist(target, contentType) {
  return /\.m3u8?$/i.test(target.pathname) ||
    /(?:mpegurl|vnd\.apple\.mpegurl)/i.test(contentType || "");
}

function isCacheableHlsSegment(target) {
  return /\.(?:ts|m4s|aac|vtt|mp4|cmfv|cmfa)$/i.test(target.pathname);
}

async function handleHls(request, ctx) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return Response.json({ error: "Method not allowed" }, {
      status: 405, headers: { ...jsonHeaders, Allow: "GET, HEAD, OPTIONS" }
    });
  }
  const url = new URL(request.url);
  const raw = url.searchParams.get("url");
  if (!raw || raw.length > 8192) {
    return Response.json({ error: "Provide a valid ?url=https://archive.org/... address" }, {
      status: 400, headers: jsonHeaders
    });
  }
  let target;
  try { target = new URL(raw); } catch {
    return Response.json({ error: "Invalid upstream URL" }, { status: 400, headers: jsonHeaders });
  }
  if (!isAllowedArchiveUrl(target)) {
    return Response.json({ error: "Only HTTPS Internet Archive hosts are allowed" }, {
      status: 403, headers: jsonHeaders
    });
  }

  const hasRange = request.headers.has("Range");
  const cache = caches.default;
  const cacheKey = new Request(request.url, { method: "GET" });
  const cacheableCandidate = request.method === "GET" && !hasRange;
  if (cacheableCandidate) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) return withHeaders(cached, { "X-Cache": "HLS-HIT" });
    } catch {}
  }

  const upstreamHeaders = new Headers();
  for (const name of ["Range", "If-Range", "If-None-Match", "If-Modified-Since"]) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }
  let fetched;
  try {
    fetched = await fetchArchiveResource(target, { method: request.method, headers: upstreamHeaders });
  } catch {
    return Response.json({ error: "Archive stream could not be reached safely" }, {
      status: 502, headers: { ...jsonHeaders, "X-Stream-Error": "upstream" }
    });
  }

  const upstream = fetched.response;
  const finalUrl = new URL(fetched.finalUrl);
  const contentType = upstream.headers.get("Content-Type") || "";
  if (request.method === "HEAD" || !upstream.ok || !isHlsPlaylist(finalUrl, contentType)) {
    const headers = streamingHeaders(upstream, request);
    if (cacheableCandidate && request.method === "GET" && upstream.status === 200 &&
        isCacheableHlsSegment(finalUrl) &&
        Number(upstream.headers.get("Content-Length") || 0) > 0 &&
        Number(upstream.headers.get("Content-Length")) <= 32 * 1024 * 1024 &&
        !upstream.headers.has("Set-Cookie")) {
      headers.set("Cache-Control", "public, max-age=" + HLS_SEGMENT_TTL);
      const response = new Response(upstream.body, { status: upstream.status, headers });
      try {
        const clone = response.clone();
        ctx.waitUntil(cache.put(cacheKey, clone).catch(() => {}));
      } catch {}
      return withHeaders(response, { "X-Cache": "HLS-MISS" });
    }
    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status, statusText: upstream.statusText, headers
    });
  }

  const length = Number(upstream.headers.get("Content-Length") || 0);
  if (length > MAX_HLS_PLAYLIST_BYTES) {
    try { await upstream.body?.cancel(); } catch {}
    return Response.json({ error: "HLS playlist exceeds the size limit" }, {
      status: 502, headers: jsonHeaders
    });
  }
  let playlist;
  try { playlist = await readBoundedText(upstream, MAX_HLS_PLAYLIST_BYTES); } catch {
    return Response.json({ error: "Could not read HLS playlist" }, { status: 502, headers: jsonHeaders });
  }
  const rewritten = rewriteHlsPlaylist(playlist, finalUrl, url);
  const isVod = /#EXT-X-ENDLIST(?:\r?\n|$)/.test(rewritten);
  const headers = new Headers({
    ...cors,
    "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Stream-Proxy": "archive-hls",
    "X-Cache": isVod ? "HLS-VOD-MISS" : "HLS-LIVE-BYPASS",
    "Cache-Control": isVod ? "public, max-age=" + HLS_PLAYLIST_TTL : "no-store"
  });
  const response = new Response(rewritten, { status: upstream.status, headers });
  if (cacheableCandidate && isVod) {
    try {
      const clone = response.clone();
      ctx.waitUntil(cache.put(cacheKey, clone).catch(() => {}));
    } catch {}
  }
  return response;
}


function decodeStreamKey(value) {
  if (!/^[A-Za-z0-9_-]{1,12000}$/.test(value || "")) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(padded), char => char.charCodeAt(0)));
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || typeof parsed.directUrl !== "string") return null;
    return parsed;
  } catch { return null; }
}

async function handleStreamProxy(request, _ctx) {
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
  // All browser Range requests go straight to Archive.org. Never prefetch an aligned media block.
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
        rangeStreaming: true, rangeBlockPrefetch: false, hlsProxy: true, secureArchiveAllowlist: true
      }, { headers: jsonHeaders });
    }
    if (url.pathname === "/catalog") {
      if (request.method === "GET") {
        const limited = await enforceRateLimit(request, env, "catalog");
        if (limited) return limited;
      }
      return handleCatalog(request, ctx);
    }
    if (url.pathname === "/hls") {
      if (["GET", "HEAD"].includes(request.method)) {
        const limited = await enforceRateLimit(request, env, "hls");
        if (limited) return limited;
      }
      return handleHls(request, ctx);
    }
    const streamKeyMatch = url.pathname.match(/^\/stream\/([A-Za-z0-9_-]{1,12000})$/);
    if (streamKeyMatch) {
      if (!["GET", "HEAD"].includes(request.method)) {
        return Response.json({ error: "Method not allowed" }, { status: 405, headers: { ...jsonHeaders, Allow: "GET, HEAD, OPTIONS" } });
      }
      const streamKey = decodeStreamKey(streamKeyMatch[1]);
      if (!streamKey || !isAllowedArchiveUrl(streamKey.directUrl)) {
        return Response.json({ error: "Invalid stream key or unsupported media host" }, { status: 400, headers: jsonHeaders });
      }
      const limited = await enforceRateLimit(request, env, "stream");
      if (limited) return limited;
      const proxyUrl = new URL("/stream", url.origin);
      proxyUrl.searchParams.set("url", streamKey.directUrl);
      const proxiedRequest = new Request(proxyUrl, request);
      return handleStreamProxy(proxiedRequest, ctx);
    }
    if (url.pathname === "/stream" || url.pathname === "/") {
      if (["GET", "HEAD"].includes(request.method)) {
        const limited = await enforceRateLimit(request, env, "stream");
        if (limited) return limited;
      }
      return handleStreamProxy(request, ctx);
    }

    return Response.json({ error: "Not found" }, { status: 404, headers: jsonHeaders });
  }
};