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
    return target.toString();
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
    const proxy = new URL('/stream', ARCHIVE_STREAM_PROXY);
    proxy.searchParams.set('url', target.toString());
    return proxy.toString();
  } catch {
    return null;
  }
}
