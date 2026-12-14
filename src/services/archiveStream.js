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

/**
 * Build the browser's direct Internet Archive attachment URL from a published
 * movie's already-validated Archive source and selected MP4 filename.
 * The browser downloads bytes from Archive.org; the Worker is not in this path.
 */
export function getArchiveMovieDirectDownloadUrl(source, fileName = '') {
  if (typeof source !== 'string' || !source.trim()) return '';
  try {
    const origin = new URL(source);
    const host = origin.hostname.toLowerCase();
    if (origin.protocol !== 'https:' ||
        (host !== 'archive.org' && !host.endsWith('.archive.org')) ||
        origin.username || origin.password) return '';

    const parts = origin.pathname.split('/').filter(Boolean);
    if (!['download', 'details', 'embed'].includes(parts[0]) ||
        !/^[a-zA-Z0-9._-]{1,200}$/.test(parts[1] || '')) return '';

    let selectedFile = typeof fileName === 'string' && fileName ? fileName : '';
    if (!selectedFile && parts[0] === 'download' && parts.length > 2) {
      selectedFile = parts.slice(2).map(part => decodeURIComponent(part)).join('/');
    }
    if (!selectedFile || selectedFile.length > 500 ||
        selectedFile.startsWith('/') ||
        selectedFile.split('/').some(part => !part || part === '.' || part === '..' ||
          part.includes(String.fromCharCode(92)) ||
          [...part].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) ||
        !/\.(?:mp4|m4v|mpeg4)$/i.test(selectedFile)) return '';

    const url = new URL('https://archive.org/download/' +
      encodeURIComponent(parts[1]) + '/' +
      selectedFile.split('/').map(part => encodeURIComponent(part)).join('/'));
    url.searchParams.set('download', '1');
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
