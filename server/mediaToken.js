import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

export const MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;
const VIDEO_EXTENSION = /\.(?:mp4|m4v|mpeg4)$/i;
const SAFE_IDENTIFIER = /^[a-zA-Z0-9._-]{1,200}$/;

function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64url');
}


export function getArchiveItemIdentifier(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || (host !== 'archive.org' && !host.endsWith('.archive.org')) ||
      url.username || url.password || (url.port && url.port !== '443')) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  let identifier = '';
  if (['download', 'details', 'embed'].includes(parts[0])) identifier = parts[1] || '';
  else {
    const index = parts.indexOf('items');
    if (index >= 0) identifier = parts[index + 1] || '';
  }
  return SAFE_IDENTIFIER.test(identifier) ? identifier : null;
}

export function getArchiveFileIdentity(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' ||
      (host !== 'archive.org' && !host.endsWith('.archive.org')) ||
      url.username || url.password || (url.port && url.port !== '443')) return null;

  const rawParts = url.pathname.split('/').filter(Boolean);
  const parts = [];
  try {
    for (const rawPart of rawParts) {
      const part = decodeURIComponent(rawPart);
      if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\') ||
          [...part].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return null;
      parts.push(part);
    }
  } catch {
    return null;
  }

  let identifierIndex = -1;
  if (['download', 'details', 'embed'].includes(parts[0])) {
    identifierIndex = 1;
  } else {
    const itemsIndex = parts.indexOf('items');
    if (itemsIndex >= 0) identifierIndex = itemsIndex + 1;
  }

  const identifier = parts[identifierIndex] || '';
  const fileParts = identifierIndex >= 0 ? parts.slice(identifierIndex + 1) : [];
  const fileName = fileParts.join('/');

  if (!SAFE_IDENTIFIER.test(identifier) || !fileName || fileName.length > 500 || !VIDEO_EXTENSION.test(fileName)) {
    return null;
  }

  // Rebuild the URL from validated, decoded path segments. Do not forward arbitrary
  // query strings, userinfo, ports, or fragments supplied by a browser.
  const pathname = '/' + rawParts.map(part => part).join('/');
  const cleanUrl = new URL(url.origin + pathname);
  return { identifier, fileName, url: cleanUrl.toString() };
}

export function createSignedMediaUrl({ id, archiveUrl, displayName, mode, secret, workerUrl, now = Date.now(), ttlSeconds = MEDIA_URL_TTL_SECONDS }) {
  const movieId = String(id ?? '');
  if (!/^\d{1,18}$/.test(movieId)) throw new TypeError('Invalid published movie id');
  if (mode !== 'stream' && mode !== 'download') throw new TypeError('Invalid media mode');
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('MEDIA_HMAC_SECRET is not configured securely');

  const identity = getArchiveFileIdentity(archiveUrl);
  if (!identity) throw new TypeError('Invalid Archive.org MP4 source');

  const expiresAt = Math.floor(now / 1000) + Math.min(MEDIA_URL_TTL_SECONDS, Math.max(60, ttlSeconds));
  const payload = {
    v: 1,
    id: movieId,
    url: identity.url,
    name: String(displayName || 'ReelBox Movie').slice(0, 180),
    mode,
    exp: expiresAt,
  };
  const encryptionKey = createHash('sha256').update(secret, 'utf8').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  // AES-GCM appends the 16-byte authentication tag. The HMAC signature then
  // authenticates the complete opaque token before the Worker attempts decryption.
  const token = encodeBase64Url(Buffer.concat([iv, ciphertext, cipher.getAuthTag()]));
  const signature = createHmac('sha256', secret).update(token).digest('base64url');
  const base = String(workerUrl || 'https://archive-movie-proxy.2aliishhfaq.workers.dev').replace(/\/+$/, '');
  // The deployed Worker exposes /stream (not /download) and expects the
  // allow-listed Archive URL in ?url=. Download mode is selected with
  // download=1, which makes the Worker stream the body with Content-Disposition:
  // attachment. Never buffer the MP4 in Vercel or the browser.
  const url = new URL('/stream', base);
  url.searchParams.set('url', identity.url);
  if (mode === 'download') {
    url.searchParams.set('download', '1');
    url.searchParams.set('filename', String(displayName || 'ReelBox Movie').slice(0, 180));
  }
  // Keep the authenticated token fields for compatibility/traceability; the
  // Worker route uses the validated Archive URL and attachment flag.
  url.searchParams.set('t', token);
  url.searchParams.set('s', signature);
  return { url: url.toString(), expiresAt };
}

export function safeArchiveVideoLink(value) {
  return getArchiveFileIdentity(value);
}
