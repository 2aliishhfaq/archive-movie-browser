export const ARCHIVE_STREAM_PROXY = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
export const FMP4_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

const ARCHIVE_HOST = host => host === 'archive.org' || host.endsWith('.archive.org');
const FMP4_EXTENSION = /\\.(?:mp4|m4v|mpeg4)$/i;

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
