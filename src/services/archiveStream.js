export const ARCHIVE_STREAM_PROXY = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
export const FMP4_INITIAL_RANGE_CHUNK_BYTES = 1024 * 1024;
export const FMP4_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

export function getFmp4RangeChunkBytes(offset, isSeekStart = false) {
  return isSeekStart || offset === 0 ? FMP4_INITIAL_RANGE_CHUNK_BYTES : FMP4_RANGE_CHUNK_BYTES;
}

const ARCHIVE_HOST = host => host === 'archive.org' || host.endsWith('.archive.org');
const R2_HOST = host => host.endsWith('.r2.dev') && host.length > '.r2.dev'.length;
export function isR2VideoUrl(source) {
  try { const url = new URL(source); return url.protocol === 'https:' && R2_HOST(url.hostname.toLowerCase()) && !url.username && !url.password; }
  catch { return false; }
}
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
    if (target.protocol !== 'https:' || !(ARCHIVE_HOST(target.hostname.toLowerCase()) || R2_HOST(target.hostname.toLowerCase()))) return null;
    if (!/\.(?:mp4|m4v|mpeg4|mkv|webm)$/i.test(target.pathname)) return null;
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


/** Route every MP4 playback candidate through the Cloudflare Worker. */
export function addArchiveStreamProxyFallbacks(sources = []) {
  const result = [];
  const seen = new Set();
  const add = source => {
    if (!source || typeof source.url !== 'string' || seen.has(source.url)) return;
    seen.add(source.url);
    result.push(source);
  };
  for (const source of Array.isArray(sources) ? sources : []) {
    const proxyUrl = getArchiveStreamProxyUrl(source.url);
    if (proxyUrl) add({ ...source, server: 'CLOUDFLARE-WORKER', url: proxyUrl });
    else if (isR2VideoUrl(source.url)) add({ ...source, server: 'R2-DIRECT' });
  }
  return result;
}
