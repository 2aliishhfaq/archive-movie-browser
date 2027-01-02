const UNSAFE_FILENAME_CHARACTERS = /[\\/:*?"<>|]/g;

export function sanitizeDownloadFilename(value, fallback = 'Reelbox Movie') {
  const cleanBase = input => String(input ?? '')
    .normalize('NFKC')
    .replace(UNSAFE_FILENAME_CHARACTERS, '')
    .split('')
    .filter(char => { const code = char.charCodeAt(0); return code >= 32 && code !== 127; })
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .replace(/\.(?:mp4|m4v|mpeg4|webm|mkv|mov|avi|mpg|ogv)$/i, '')
    .slice(0, 160)
    .replace(/[. ]+$/g, '')
    .trim();
  const base = cleanBase(value) || cleanBase(fallback) || 'Reelbox Movie';
  return base + '.mp4';
}

function metadataNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const match = String(value).match(/\d{1,3}/);
  if (!match) return null;
  const number = Number(match[0]);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function buildDownloadFilename({ title, seasonNumber, season, episodeNumber, episode } = {}) {
  const showTitle = String(title || 'Reelbox Movie').trim();
  const seasonValue = metadataNumber(seasonNumber ?? season);
  const episodeValue = metadataNumber(episodeNumber ?? episode);
  let label = showTitle;
  if (seasonValue !== null && episodeValue !== null) {
    label += ' - S' + String(seasonValue).padStart(2, '0') + 'E' + String(episodeValue).padStart(2, '0');
  } else if (seasonValue !== null) {
    label += ' - Season ' + String(seasonValue).padStart(2, '0');
  }
  return sanitizeDownloadFilename(label);
}

export function createDownloadContentDisposition(value) {
  const filename = sanitizeDownloadFilename(value);
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_');
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase()
  );
  return 'attachment; filename="' + asciiFallback + '"; filename*=UTF-8\'\'' + encoded;
}
