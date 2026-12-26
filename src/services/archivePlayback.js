const VIDEO_FILE = /\.(?:mp4|m4v|mpeg4)$/i;
const SAFE_IDENTIFIER = /^[a-zA-Z0-9._-]{1,200}$/;
const SAFE_DATANODE = /^ia\d+\.us\.archive\.org$/i;

export function isFastStartArchiveFileName(fileName) {
  const name = String(fileName || '').split(/[?#]/, 1)[0];
  return /\.ia\.mp4$/i.test(name) || /_512kb\.mp4$/i.test(name);
}

export function getFailoverResumeTime(time, duration) {
  const position = Number(time);
  if (!Number.isFinite(position) || position <= 0) return 0;
  const length = Number(duration);
  return Number.isFinite(length) && length > 0 ? Math.min(position, Math.max(0, length - 1)) : position;
}

export function getArchiveItemIdentifier(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== 'archive.org' && !host.endsWith('.archive.org'))) return null;
    const [section, identifier] = url.pathname.split('/').filter(Boolean);
    if (!['download', 'details', 'embed'].includes(section) || !SAFE_IDENTIFIER.test(identifier || '')) return null;
    return identifier;
  } catch {
    return null;
  }
}

export function getArchiveItemFileName(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== 'archive.org' && !host.endsWith('.archive.org'))) return null;
    const [section, identifier, ...fileParts] = url.pathname.split('/').filter(Boolean);
    if (section !== 'download' || !SAFE_IDENTIFIER.test(identifier || '') || !fileParts.length) return null;
    return fileParts.map(part => decodeURIComponent(part)).join('/');
  } catch {
    return null;
  }
}



/**
 * Find Archive's smaller H.264 512kb derivative for the same upload path.
 * The match is path-aware so a similarly named different film is never selected.
 */
export function getLowBandwidthArchiveVideoCandidate(files = [], currentFileName = '') {
  const normalize = value => String(value || '')
    .replace(/\\/g, '/')
    .split('/')
    .map(part => part.toLowerCase())
    .join('/')
    .replace(/(?:\.ia)?\.(?:mp4|m4v|mpeg4)$/i, '')
    .replace(/_512kb$/i, '');
  const current = normalize(currentFileName);
  if (!current) return null;
  return (Array.isArray(files) ? files : [])
    .filter(file => {
      if (!file || typeof file.name !== 'string' || !VIDEO_FILE.test(file.name)) return false;
      if (normalize(file.name) !== current) return false;
      return /_512kb\.(?:mp4|m4v|mpeg4)$/i.test(file.name) ||
        /512\s?kb/i.test(String(file.format || ''));
    })
    .sort((left, right) => {
      const leftSize = Number(left.size) || Number.POSITIVE_INFINITY;
      const rightSize = Number(right.size) || Number.POSITIVE_INFINITY;
      return leftSize - rightSize;
    })[0] || null;
}

export function getArchiveVideoCandidates(files = []) {
  return (Array.isArray(files) ? files : [])
    .filter(file => file && typeof file.name === 'string' && file.name.length < 500 && VIDEO_FILE.test(file.name))
    .map(file => {
      const name = file.name.toLowerCase();
      const format = String(file.format || '').toLowerCase();
      let score = 1000;
      if (name.endsWith('.ia.mp4')) score += 240;
      else if (format.includes('h.264') || format.includes('h264')) score += 150;
      else if (/_512kb\.mp4$/.test(name)) score += 80;
      if (file.source && file.source !== 'original') score += 10;
      return { file, score, size: Number(file.size || 0) };
    })
    .sort((left, right) => right.score - left.score || right.size - left.size)
    .map(item => item.file);
}

function filenameUrlPath(fileName) {
  return String(fileName || '').split('/').map(segment => encodeURIComponent(segment)).join('/');
}

function archiveDownloadUrl(identifier, fileName) {
  return `https://archive.org/download/${encodeURIComponent(identifier)}/${filenameUrlPath(fileName)}`;
}

function validArchiveDirectory(metadata, identifier) {
  const directory = String(metadata?.dir || '');
  if (!/^\/(?:\d+\/)?items\/[a-zA-Z0-9._-]{1,200}$/.test(directory)) return null;
  const lastPart = directory.split('/').pop();
  return lastPart === identifier ? directory : null;
}

export function getArchiveDatanodeSources(metadata, identifier, fileName) {
  if (!SAFE_IDENTIFIER.test(String(identifier || '')) || !VIDEO_FILE.test(String(fileName || ''))) return [];
  const directory = validArchiveDirectory(metadata, identifier);
  if (!directory) return [];

  const d1 = String(metadata?.d1 || metadata?.server || '').toLowerCase();
  const d2 = String(metadata?.d2 || '').toLowerCase();
  const result = [];
  if (SAFE_DATANODE.test(d1)) {
    result.push({ server: 'D1', fileName, url: `https://${d1}${directory}/${filenameUrlPath(fileName)}` });
  }
  if (SAFE_DATANODE.test(d2) && d2 !== d1) {
    result.push({ server: 'D2', fileName, url: `https://${d2}${directory}/${filenameUrlPath(fileName)}` });
  }
  return result;
}

export function buildArchivePlaybackSources(metadata, identifier, fileName) {
  const datanodes = getArchiveDatanodeSources(metadata, identifier, fileName);
  return [
    ...datanodes,
    { server: 'ARCHIVE', fileName, url: archiveDownloadUrl(identifier, fileName) },
  ];
}

function episodeFromName(fileName) {
  const normalized = String(fileName || '').replace(/\\/g, '/');
  const basename = normalized.split('/').pop() || '';
  const stem = basename.replace(/(?:\.ia)?\.(?:mp4|m4v|mpeg4)$/i, '');
  const sxe = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(?:p)?(\d{1,3})(?=$|[^0-9])/i.exec(normalized);
  const xStyle = /(?:^|[^0-9])(\d{1,2})x(\d{1,3})(?=$|[^0-9])/i.exec(normalized);
  const seasonEpisode = /season[ ._-]*(\d{1,2})[ ._-]*(?:episode|ep|e)[ ._-]*(\d{1,3})/i.exec(normalized);

  let season = null;
  let episode = null;
  if (sxe) {
    season = Number(sxe[1]);
    episode = Number(sxe[2]);
  } else if (xStyle) {
    season = Number(xStyle[1]);
    episode = Number(xStyle[2]);
  } else if (seasonEpisode) {
    season = Number(seasonEpisode[1]);
    episode = Number(seasonEpisode[2]);
  } else {
    const seasonFolder = /(?:^|\/)(?:season|s)[ ._-]*(\d{1,2})(?:\/|$)/i.exec(normalized);
    const episodePrefix = /^(?:episode|ep|e)[ ._-]*(\d{1,3})(?=$|[ ._-])/i.exec(stem);
    const numberedPrefix = /^(\d{1,3})(?=$|[ ._-])/i.exec(stem);
    if (seasonFolder && (episodePrefix || numberedPrefix)) {
      season = Number(seasonFolder[1]);
      episode = Number((episodePrefix || numberedPrefix)[1]);
    }
  }

  if (!Number.isInteger(season) || !Number.isInteger(episode) || season < 0 || episode < 0) return null;
  let title = stem
    .replace(/(?:^|[ ._-])s\d{1,2}[ ._-]*e(?:p)?\d{1,3}(?=$|[ ._-])/ig, ' ')
    .replace(/season[ ._-]*\d{1,2}[ ._-]*(?:episode|ep|e)[ ._-]*\d{1,3}/ig, ' ')
    .replace(/^(?:episode|ep|e)[ ._-]*\d{1,3}(?=$|[ ._-])/i, ' ')
    .replace(/^\d{1,3}(?=$|[ ._-])/, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-\s]+|[-\s]+$/g, '')
    .trim();
  if (!title || /^s\d{1,2}e\d{1,3}$/i.test(title)) title = `Episode ${episode}`;
  return { season, episode, file: fileName, title };
}

function episodeQuality(file) {
  const name = String(file.name || '').toLowerCase();
  const format = String(file.format || '').toLowerCase();
  return (name.endsWith('.ia.mp4') ? 3 : format.includes('h.264') || format.includes('h264') ? 2 : /_512kb\.mp4$/.test(name) ? 1 : 0) * 1e12 + Number(file.size || 0);
}

export function groupArchiveSeasons(files = []) {
  const episodes = new Map();
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file.name !== 'string' || !VIDEO_FILE.test(file.name)) continue;
    const parsed = episodeFromName(file.name);
    if (!parsed) continue;
    const key = `${parsed.season}:${parsed.episode}`;
    const previous = episodes.get(key);
    if (!previous || episodeQuality(file) > episodeQuality(previous.source)) {
      episodes.set(key, { ...parsed, source: file });
    }
  }

  const seasons = new Map();
  for (const value of episodes.values()) {
    const episode = { ...value };
    delete episode.source;
    if (!seasons.has(episode.season)) seasons.set(episode.season, []);
    seasons.get(episode.season).push(episode);
  }
  return [...seasons.entries()]
    .sort(([left], [right]) => left - right)
    .map(([season, seasonEpisodes]) => ({
      season,
      episodes: seasonEpisodes.sort((left, right) => left.episode - right.episode || left.file.localeCompare(right.file)),
    }));
}


/** Advance a failed/stalled MP4 source without losing the current playback position. */
export function advanceArchivePlaybackSource(state, sourceUrl, time, duration) {
  if (!state || state.sources?.[state.index]?.url !== sourceUrl) return state;
  const resumeAt = getFailoverResumeTime(time, duration);
  return state.index + 1 < state.sources.length
    ? { ...state, index: state.index + 1, resumeAt }
    : { ...state, status: 'fallback', sources: [], index: 0, resumeAt: 0 };
}
