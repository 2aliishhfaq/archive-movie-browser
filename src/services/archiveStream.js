import { sanitizeDownloadFilename } from '../../shared/downloadFilename.js';
export const ARCHIVE_STREAM_PROXY = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
export const FMP4_INITIAL_RANGE_CHUNK_BYTES = 1024 * 1024;
export const FMP4_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;
export const ARCHIVE_WORKER_QUOTA_RESET_KEY = 'reelbox_cf_quota_reset_at_utc';
export const ARCHIVE_WORKER_FAILURE_COOLDOWN_MS = 20 * 60 * 1000;

let memoryResetAtUtc = 0;
let consecutiveWorkerFailures = 0;
let postResetProbePending = false;

export function getNextUtcMidnight(now = Date.now()) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0);
}

function readStoredResetAt() {
  try {
    const value = Number(globalThis.localStorage?.getItem(ARCHIVE_WORKER_QUOTA_RESET_KEY));
    if (Number.isFinite(value) && value > 0) return value;
  } catch { /* Private browsing may block localStorage; page memory remains available. */ }
  return memoryResetAtUtc;
}

function writeResetAt(resetAtUtc) {
  memoryResetAtUtc = resetAtUtc;
  try { globalThis.localStorage?.setItem(ARCHIVE_WORKER_QUOTA_RESET_KEY, String(resetAtUtc)); } catch { /* Memory fallback. */ }
}

export function getArchiveWorkerCircuitResetAt(now = Date.now()) {
  const resetAtUtc = readStoredResetAt();
  if (!resetAtUtc || now < resetAtUtc) return resetAtUtc;
  memoryResetAtUtc = 0;
  postResetProbePending = true;
  try { globalThis.localStorage?.removeItem(ARCHIVE_WORKER_QUOTA_RESET_KEY); } catch { /* Optional storage. */ }
  consecutiveWorkerFailures = 0;
  return 0;
}

export function isArchiveWorkerCircuitOpen(now = Date.now()) {
  return getArchiveWorkerCircuitResetAt(now) > now;
}

export function recordArchiveWorkerFailure({ status = 0, proxyError = '', body = '', networkError = false } = {}, now = Date.now()) {
  const quotaFailure = Number(status) === 429 || /1027|QUOTA_EXCEEDED/i.test(String(proxyError) + ' ' + String(body));
  if (quotaFailure) {
    consecutiveWorkerFailures = 0;
    const resetAtUtc = getNextUtcMidnight(now);
    writeResetAt(resetAtUtc);
    console.warn('[ReelBox stream circuit] Worker daily quota exhausted; using direct Archive until UTC reset.', { resetAtUtc });
    return { opened: true, reason: 'quota', resetAtUtc };
  }
  if (postResetProbePending && (Number(status) === 503 || networkError)) {
    postResetProbePending = false;
    consecutiveWorkerFailures = 0;
    const resetAtUtc = now + ARCHIVE_WORKER_FAILURE_COOLDOWN_MS;
    writeResetAt(resetAtUtc);
    console.warn('[ReelBox stream circuit] First post-reset Worker probe failed; using direct Archive during cooldown.', { resetAtUtc });
    return { opened: true, reason: 'post-reset-unavailable', resetAtUtc };
  }
  if (Number(status) === 503 || networkError) {
    consecutiveWorkerFailures += 1;
    if (consecutiveWorkerFailures >= 2) {
      const resetAtUtc = now + ARCHIVE_WORKER_FAILURE_COOLDOWN_MS;
      writeResetAt(resetAtUtc);
      consecutiveWorkerFailures = 0;
      console.warn('[ReelBox stream circuit] Worker failed twice; using direct Archive during cooldown.', { resetAtUtc });
      return { opened: true, reason: 'unavailable', resetAtUtc };
    }
  } else { consecutiveWorkerFailures = 0; postResetProbePending = false; }
  return { opened: false, reason: 'worker-failure', resetAtUtc: getArchiveWorkerCircuitResetAt(now) };
}

export function clearArchiveWorkerCircuit() {
  memoryResetAtUtc = 0;
  consecutiveWorkerFailures = 0;
  postResetProbePending = false;
  try { globalThis.localStorage?.removeItem(ARCHIVE_WORKER_QUOTA_RESET_KEY); } catch { /* Optional storage. */ }
}

export function recordArchiveWorkerSuccess() { consecutiveWorkerFailures = 0; postResetProbePending = false; }

export function getFmp4RangeChunkBytes(offset, isSeekStart = false) {
  return isSeekStart || offset === 0 ? FMP4_INITIAL_RANGE_CHUNK_BYTES : FMP4_RANGE_CHUNK_BYTES;
}

const ARCHIVE_HOST = host => host === 'archive.org' || host.endsWith('.archive.org');
const FMP4_EXTENSION = /\.(?:mp4|m4v|mpeg4)$/i;

/**
 * Keep MP4 media traffic on Internet Archive's CDN.
 *
 * A browser issues many Range requests during playback and seeking. Sending every
 * Range request through a Worker consumes a Worker invocation each time, even when
 * the Worker serves bytes from its edge cache. Direct media URLs remove that
 * per-segment Worker cost; the Worker remains available for catalogue/API work.
 */
export function getArchiveStreamUrl(source) {
  try {
    const target = new URL(source);
    if (target.protocol !== 'https:' || !ARCHIVE_HOST(target.hostname.toLowerCase())) return source;
    if (!FMP4_EXTENSION.test(target.pathname)) return source;
    const streamKey = btoa(JSON.stringify({
      directUrl: target.toString(),
      referer: 'https://archive.org'
    })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    return new URL('/stream/' + streamKey, ARCHIVE_STREAM_PROXY).toString();
  } catch {
    return source;
  }
}

export function isFmp4FileName(name) {
  return typeof name === 'string' && FMP4_EXTENSION.test(name);
}


/** True when browser network hints suggest a constrained mobile connection. */
export function prefersEdgeStreamProxy(connection = globalThis.navigator?.connection) {
  return connection?.saveData === true ||
    /^(?:slow-2g|2g|3g)$/i.test(String(connection?.effectiveType || '').trim());
}

/** Build a same-origin-safe Worker URL only for HTTPS Archive MP4 resources. */
export function getArchiveStreamProxyUrl(source) {
  try {
    const target = new URL(source);
    if (target.protocol !== 'https:' || !ARCHIVE_HOST(target.hostname.toLowerCase())) return null;
    if (!FMP4_EXTENSION.test(target.pathname)) return null;
    const streamKey = btoa(JSON.stringify({
      directUrl: target.toString(),
      referer: 'https://archive.org'
    })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    return new URL('/stream/' + streamKey, ARCHIVE_STREAM_PROXY).toString();
  } catch {
    return null;
  }
}


/** Build a Worker attachment URL for one-click downloads without opening Archive.org. */
export function getArchiveDownloadProxyUrl(source, fileName = '') {
  try {
    const target = new URL(source);
    if (target.protocol !== 'https:' || !ARCHIVE_HOST(target.hostname.toLowerCase())) return null;
    if (!FMP4_EXTENSION.test(target.pathname)) return null;
    if (isArchiveWorkerCircuitOpen()) return target.toString();
    const proxy = new URL('/download', ARCHIVE_STREAM_PROXY);
    proxy.searchParams.set('url', target.toString());
    const safeName = sanitizeDownloadFilename(fileName || 'Reelbox Movie.mp4');
    proxy.searchParams.set('name', safeName);
    return proxy.toString();
  } catch {
    return null;
  }
}


/**
 * Prefer direct Archive storage/CDN URLs for media bytes, avoiding the extra
 * Worker hop and its per-range invocation/quota cost. Keep Worker routes as
 * ordered fallbacks in case direct Archive delivery is blocked or unavailable.
 */
export function addArchiveStreamProxyFallbacks(sources = []) {
  const direct = [];
  const proxyFallbacks = [];
  const seen = new Set();
  const seenWorkerFiles = new Set();
  const add = (target, source) => {
    if (!source || typeof source.url !== 'string' || seen.has(source.url)) return;
    seen.add(source.url);
    target.push(source);
  };
  for (const source of Array.isArray(sources) ? sources : []) {
    add(direct, source);
    if (isArchiveWorkerCircuitOpen()) continue;
    const proxyUrl = getArchiveStreamProxyUrl(source.url);
    if (!proxyUrl) continue;
    let fileKey = '';
    try { fileKey = new URL(source.url).pathname; } catch { /* Invalid source URL. */ }
    if (fileKey && seenWorkerFiles.has(fileKey)) continue;
    if (fileKey) seenWorkerFiles.add(fileKey);
    add(proxyFallbacks, { ...source, server: 'CLOUDFLARE-WORKER', url: proxyUrl });
  }
  return [...direct, ...proxyFallbacks];
}
