export const ARCHIVE_STREAM_PROXY = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
export const FMP4_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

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
    const proxy = new URL('/stream', ARCHIVE_STREAM_PROXY);
    proxy.searchParams.set('url', target.toString());
    proxy.searchParams.set('download', '1');
    const safeName = String(fileName || '').split('/').filter(Boolean).pop() || '';
    if (safeName) proxy.searchParams.set('filename', safeName);
    return proxy.toString();
  } catch {
    return null;
  }
}


/**
 * Keep MP4 playback on Archive's own CDN. The Worker is an emergency fallback,
 * never the primary route: every browser Range request through it consumes one
 * of the Free plan's daily Worker invocations and adds another network hop.
 * Keep direct CDN first on normal connections to avoid unnecessary Worker
 * invocations. On constrained links, try the cached edge route first; the direct
 * Archive URL remains the immediate fallback if the edge cache misses or fails.
 */
export function addArchiveStreamProxyFallbacks(sources = [], preferEdge = false) {
  const result = [];
  const seen = new Set();
  const add = source => {
    if (!source || typeof source.url !== 'string' || seen.has(source.url)) return;
    seen.add(source.url);
    result.push(source);
  };
  for (const source of Array.isArray(sources) ? sources : []) {
    const proxyUrl = getArchiveStreamProxyUrl(source.url);
    const edgeSource = proxyUrl
      ? { ...source, server: String(source.server || 'ARCHIVE') + '-EDGE', url: proxyUrl }
      : null;
    if (preferEdge) add(edgeSource);
    add(source);
    if (!preferEdge) add(edgeSource);
  }
  return result;
}
