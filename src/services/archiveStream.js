export const ARCHIVE_STREAM_PROXY = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
export const FMP4_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

const ARCHIVE_HOST = host => host === 'archive.org' || host.endsWith('.archive.org');
const FMP4_EXTENSION = /\.(?:mp4|m4v|mpeg4)$/i;

/**
 * Route Archive.org MP4 files through the existing range-aware edge proxy.
 * The Worker serves a 1 MiB startup block, then aligned 8 MiB cached blocks.
 * If the Worker is unavailable, the player retries the same Archive URL directly.
 */
export function getArchiveStreamUrl(source) {
  try {
    const target = new URL(source);
    if (target.protocol !== 'https:' || !ARCHIVE_HOST(target.hostname.toLowerCase())) return source;
    if (!FMP4_EXTENSION.test(target.pathname)) return source;
    const proxy = new URL('/stream', ARCHIVE_STREAM_PROXY);
    proxy.searchParams.set('url', target.toString());
    return proxy.toString();
  } catch {
    return source;
  }
}

export function getArchiveDownloadUrl(source) {
  if (typeof source !== 'string' || !source.trim()) return '';
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:' && (host === 'archive.org' || host.endsWith('.archive.org'))) {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'download' && parts[1]) url.searchParams.set('download', '1');
    }
    return url.toString();
  } catch {
    return '';
  }
}

export function isArchiveDownloadUrl(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'archive.org' || host.endsWith('.archive.org')) && url.pathname.startsWith('/download/');
  } catch {
    return false;
  }
}

export function isFmp4FileName(name) {
  return typeof name === 'string' && FMP4_EXTENSION.test(name);
}


/**
 * Build a public-facing download URL using only the Admin-published database id
 * and selected episode index. The Archive.org source remains server-side in the
 * Cloudflare Worker; the browser never receives the origin video URL.
 */
export function getArchiveMovieDownloadUrl(movieId, episodeIndex = 0, fileName = '') {
  const id = String(movieId ?? '');
  const episode = Number(episodeIndex);
  if (!/^\d{1,18}$/.test(id) || !Number.isInteger(episode) || episode < 0 || episode > 39) return '';
  const url = new URL('/download', ARCHIVE_STREAM_PROXY);
  url.searchParams.set('id', id);
  url.searchParams.set('episode', String(episode));
  if (fileName) {
    const path = String(fileName);
    const parts = path.split('/');
    if (path.length > 500 || path.startsWith('/') ||
        parts.some(part => !part || part === '.' || part === '..' || part.includes(String.fromCharCode(92)) ||
          [...part].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) ||
        !FMP4_EXTENSION.test(path)) return '';
    url.searchParams.set('file', path);
  }
  return url.toString();
}
