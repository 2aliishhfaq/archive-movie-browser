const MAX_LINKS = 40;
const MAX_URL_LENGTH = 2000;
const MAX_TITLE_LENGTH = 120;

function isArchiveUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const archive = host === 'archive.org' || host.endsWith('.archive.org');
    const r2 = host.endsWith('.r2.dev') && host.length > '.r2.dev'.length;
    return url.protocol === 'https:' && (archive || r2) &&
      !url.username && !url.password && (!url.port || url.port === '443');
  } catch {
    return false;
  }
}

/** Canonical movies.movie_links JSONB shape: [{ title, url }, ...]. */
export function normalizeMovieLinks(value, fallbackMovieLink = '') {
  let entries = value;
  if (typeof entries === 'string') {
    const trimmed = entries.trim();
    if (trimmed.startsWith('[')) {
      try { entries = JSON.parse(trimmed); }
      catch { throw new Error('Video links JSON is invalid. Check the square brackets and commas.'); }
    } else entries = trimmed ? [trimmed] : [];
  }
  if (entries === null || entries === undefined) entries = [];
  if (!Array.isArray(entries)) throw new Error('Video links must be a single HTTPS Archive.org or Cloudflare R2 URL, or a JSON array.');
  if (entries.length > MAX_LINKS) throw new Error('A movie can have at most ' + MAX_LINKS + ' video links.');

  const links = [];
  const seen = new Set();
  for (const [index, entry] of entries.entries()) {
    const urlValue = typeof entry === 'string' ? entry :
      entry && typeof entry === 'object' && !Array.isArray(entry) ? entry.url ?? entry.link ?? entry.movie_link : null;
    const url = typeof urlValue === 'string' ? urlValue.trim() : '';
    if (!url || url.length > MAX_URL_LENGTH || !isArchiveUrl(url)) {
      throw new Error('Video link ' + (index + 1) + ' must be a valid HTTPS Archive.org or Cloudflare R2 URL.');
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const rawTitle = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry.title ?? entry.name ?? '' : '';
    const title = typeof rawTitle === 'string' ? rawTitle.trim().slice(0, MAX_TITLE_LENGTH) : '';
    links.push({ title: title || 'Episode ' + (links.length + 1), url });
  }
  if (!links.length && fallbackMovieLink) return normalizeMovieLinks(fallbackMovieLink);
  return links;
}

export function parseMovieLinksInput(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) throw new Error('Add one video URL or paste a JSON array of episode links.');
  const links = normalizeMovieLinks(input);
  if (!links.length) throw new Error('Add at least one video URL.');
  return links;
}

export function formatMovieLinksForEditor(movieLinks, movieLink) {
  const links = normalizeMovieLinks(movieLinks, movieLink);
  if (links.length <= 1) return links[0]?.url || '';
  return JSON.stringify(links, null, 2);
}
