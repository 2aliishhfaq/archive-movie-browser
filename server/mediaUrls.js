import { neon } from '@neondatabase/serverless';
import { getAppLockState } from '../api/_app-lock.js';
import { normalizeMovieLinks } from '../src/services/movieLinks.js';
import { createSignedMediaUrl, getArchiveFileIdentity, getArchiveItemIdentifier } from './mediaToken.js';

const json = (res, status, body) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
};

function isAllowedSigningOrigin(req) {
  const allowed = new Set(['https://reelboxe.vercel.app']);
  if (process.env.APP_ORIGIN) {
    try { allowed.add(new URL(process.env.APP_ORIGIN).origin); } catch {}
  }
  // Preview deployments are allowed only on their own Vercel deployment origin.
  if (process.env.VERCEL_URL && process.env.VERCEL_ENV !== 'production') {
    allowed.add('https://' + process.env.VERCEL_URL);
  }

  const origin = req.headers?.origin;
  const referer = req.headers?.referer || req.headers?.referrer;
  let suppliedOrigin = '';
  try {
    if (origin) suppliedOrigin = new URL(origin).origin;
    else if (referer) suppliedOrigin = new URL(referer).origin;
  } catch {
    return false;
  }
  return Boolean(suppliedOrigin && allowed.has(suppliedOrigin));
}

function readInput(req) {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

function safeMovieTitle(value) {
  return String(value || 'ReelBox Movie')
    .normalize('NFKC')
    .replace(/[\\/\\?%*:|"<>]/g, ' ')
    .split('')
    .filter(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140) || 'ReelBox Movie';
}

export async function handleMediaUrls(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }
  if (!isAllowedSigningOrigin(req)) return json(res, 403, { error: 'Media URLs may only be issued to ReelBox.' });

  let lock;
  try {
    lock = await getAppLockState();
  } catch {
    return json(res, 503, { error: 'Unable to verify ReelBox access. Please retry.' });
  }
  if (lock.locked) return json(res, 423, { error: 'ReelBox is locked.' });

  const body = readInput(req);
  const id = String(body?.id ?? '');
  const episodeIndex = Number(body?.episodeIndex ?? 0);
  const requestedFileName = typeof body?.fileName === 'string' ? body.fileName : '';
  const requestedSources = Array.isArray(body?.sources) ? body.sources : [];

  if (!/^\d{1,18}$/.test(id) || !Number.isInteger(episodeIndex) || episodeIndex < 0 || episodeIndex > 39 ||
      requestedFileName.length > 500 || requestedSources.length < 1 || requestedSources.length > 12) {
    return json(res, 400, { error: 'A valid published movie, episode, and MP4 source list are required.' });
  }

  if (!process.env.DATABASE_URL || !process.env.MEDIA_HMAC_SECRET) {
    return json(res, 503, { error: 'Media signing is not configured.' });
  }

  try {
    const sql = neon(process.env.DATABASE_URL, { fetchOptions: { signal: AbortSignal.timeout(8000) } });
    const rows = await sql`SELECT id, movie_name, movie_link, movie_links FROM public.movies WHERE id = ${id} LIMIT 1`;
    const movie = rows[0];
    if (!movie) return json(res, 404, { error: 'Published movie not found.' });

    const links = normalizeMovieLinks(movie.movie_links, movie.movie_link);
    const selectedLink = links[episodeIndex];
    if (!selectedLink) return json(res, 404, { error: 'Published episode not found.' });
    const baseIdentifier = getArchiveItemIdentifier(selectedLink.url);
    const baseIdentity = getArchiveFileIdentity(selectedLink.url);
    if (!baseIdentifier) return json(res, 400, { error: 'Published Archive.org item is invalid.' });

    const sources = [];
    const seen = new Set();
    for (const candidate of requestedSources) {
      if (!candidate || typeof candidate.url !== 'string') continue;
      const identity = getArchiveFileIdentity(candidate.url);
      if (!identity || identity.identifier !== baseIdentifier || seen.has(identity.url)) continue;
      seen.add(identity.url);
      sources.push({
        server: typeof candidate.server === 'string' ? candidate.server.slice(0, 20) : 'ARCHIVE',
        fileName: identity.fileName,
        url: identity.url,
      });
    }

    // If the frontend supplied no usable alternatives, use the published MP4 itself.
    const primary = requestedFileName
      ? getArchiveFileIdentity(`https://archive.org/download/${encodeURIComponent(baseIdentifier)}/${requestedFileName.split('/').map(encodeURIComponent).join('/')}`)
      : baseIdentity || (sources[0] ? getArchiveFileIdentity(sources[0].url) : null);
    if (!primary || primary.identifier !== baseIdentifier) {
      return json(res, 400, { error: 'The selected MP4 file is invalid.' });
    }
    if (!sources.length) {
      sources.push({ server: 'ARCHIVE', fileName: primary.fileName, url: primary.url });
    }

    const downloadFile = requestedFileName || primary.fileName;
    const downloadIdentity = getArchiveFileIdentity(`https://archive.org/download/${encodeURIComponent(baseIdentifier)}/${downloadFile.split('/').map(encodeURIComponent).join('/')}`);
    if (!downloadIdentity || downloadIdentity.identifier !== baseIdentifier) {
      return json(res, 400, { error: 'The selected download file is invalid.' });
    }

    const displayName = safeMovieTitle(movie.movie_name) + (links.length > 1 ? ` - ${selectedLink.title}` : '');
    const workerUrl = process.env.MEDIA_WORKER_URL || 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
    const signedSources = sources.map(source => ({
      server: source.server,
      fileName: source.fileName,
      url: createSignedMediaUrl({
        id,
        archiveUrl: source.url,
        displayName,
        mode: 'stream',
        secret: process.env.MEDIA_HMAC_SECRET,
        workerUrl,
      }).url,
    }));
    const downloadUrl = createSignedMediaUrl({
      id,
      archiveUrl: downloadIdentity.url,
      displayName,
      mode: 'download',
      secret: process.env.MEDIA_HMAC_SECRET,
      workerUrl,
    }).url;

    return json(res, 200, {
      streamSources: signedSources,
      downloadUrl,
      expiresIn: 24 * 60 * 60,
    });
  } catch (error) {
    console.error('media-url-signing-failed', error.message);
    return json(res, 503, { error: 'Could not create secure media URLs. Please retry.' });
  }
}
