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
    const parts = url.pathname.split('/').filter(Boolean);
    const identifier = ['download', 'details', 'embed'].includes(parts[0])
      ? parts[1]
      : /^\d+$/.test(parts[0] || '') && parts[1] === 'items'
        ? parts[2]
        : null;
    return SAFE_IDENTIFIER.test(identifier || '') ? identifier : null;
  } catch {
    return null;
  }
}

export function getArchiveItemFileName(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== 'archive.org' && !host.endsWith('.archive.org'))) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const fileParts = parts[0] === 'download' && SAFE_IDENTIFIER.test(parts[1] || '')
      ? parts.slice(2)
      : /^\d+$/.test(parts[0] || '') && parts[1] === 'items' && SAFE_IDENTIFIER.test(parts[2] || '')
        ? parts.slice(3)
        : [];
    if (!fileParts.length) return null;
    return fileParts.map(part => decodeURIComponent(part)).join('/');
  } catch {
    return null;
  }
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

/**
 * Add connection hints for trusted Archive storage origins.
 */
export function preconnectArchiveMedia(sources = []) {
  if (typeof document === 'undefined') return;
  const origins = new Set();
  for (const source of Array.isArray(sources) ? sources : []) {
    try {
      const url = new URL(source?.url);
      if (url.protocol === 'https:' && SAFE_DATANODE.test(url.hostname)) origins.add(url.origin);
    } catch { /* Ignore malformed optional sources. */ }
  }
  for (const origin of origins) {
    if (document.querySelector('link[rel="preconnect"][href="' + origin + '"]')) continue;
    const preconnect = document.createElement('link');
    preconnect.rel = 'preconnect';
    preconnect.href = origin;
    preconnect.crossOrigin = 'anonymous';
    document.head.appendChild(preconnect);
    const dns = document.createElement('link');
    dns.rel = 'dns-prefetch';
    dns.href = origin;
    document.head.appendChild(dns);
  }
}

/**
 * Race only validated, unsigned D1/D2 origins. Signed Worker URLs are never
 * probed, preserving HMAC signatures and avoiding unnecessary Worker quota use.
 */
export async function rankArchiveDatanodeSources(sources = [], {
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const input = Array.isArray(sources) ? sources : [];
  preconnectArchiveMedia(input);
  const datanodes = input.filter(source => {
    try {
      const url = new URL(source?.url);
      return url.protocol === 'https:' && SAFE_DATANODE.test(url.hostname) &&
        ['D1', 'D2'].includes(source.server);
    } catch { return false; }
  });
  if (datanodes.length < 2 || typeof fetchImpl !== 'function' ||
      typeof AbortController !== 'function') return input;

  const controllers = datanodes.map(() => new AbortController());
  let timeoutId;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(() => {
      controllers.forEach(controller => controller.abort());
      resolve(null);
    }, timeoutMs);
  });
  const probes = datanodes.map((source, index) => {
    const started = Date.now();
    return fetchImpl(source.url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers: { Range: 'bytes=0-0' },
      signal: controllers[index].signal,
    }).then(async response => {
      const valid = response && (response.status === 206 || response.status === 200) &&
        response.type !== 'opaque';
      try { await response?.body?.cancel(); } catch { /* The tiny probe is disposable. */ }
      return valid ? { source, elapsed: Date.now() - started } : null;
    }).catch(() => null);
  });
  try {
    const results = await Promise.race([Promise.all(probes), timeout]);
    if (!results) return input;
    const ranked = results.filter(Boolean).sort((a, b) => a.elapsed - b.elapsed).map(item => item.source);
    if (!ranked.length) return input;
    const ordered = [...ranked, ...datanodes.filter(source => !ranked.includes(source))];
    let cursor = 0;
    return input.map(source => datanodes.includes(source) ? ordered[cursor++] : source);
  } finally {
    clearTimeout(timeoutId);
    controllers.forEach(controller => { if (!controller.signal.aborted) controller.abort(); });
  }
}

export function buildArchivePlaybackSources(metadata, identifier, fileName) {
  const datanodes = getArchiveDatanodeSources(metadata, identifier, fileName);
  const directSources = [
    ...datanodes,
    { server: 'ARCHIVE', fileName, url: archiveDownloadUrl(identifier, fileName) },
  ];
  // Playback must stay on Internet Archive. Try both assigned storage nodes,
  // then the canonical /download URL; never route MP4 bytes through a Worker.
  return directSources.filter((source, index, all) =>
    all.findIndex(candidate => candidate.url === source.url) === index
  );
}


/**
 * Resolve a signed Worker ticket for the currently selected unsigned Archive
 * source. Ranking may reorder D1/D2, so array indexes are not stable identities.
 */
export function matchSignedArchivePlaybackSource(source, signedSources = []) {
  if (!source || !Array.isArray(signedSources)) return null;
  // Older/direct catalogue entries can omit fileName even though their Archive
  // URL contains it. Resolve that identity from the URL before comparing tickets.
  const sourceFileName = source.fileName || getArchiveItemFileName(source.url);
  const sourceServer = String(source.server || '').toUpperCase();
  return signedSources.find(candidate =>
    candidate &&
    String(candidate.server || '').toUpperCase() === sourceServer &&
    candidate.fileName === sourceFileName
  ) || null;
}

export function isBrowserPlayableArchiveFileName(fileName) {
  return VIDEO_FILE.test(String(fileName || '').split(/[?#]/, 1)[0]);
}

/**
 * Find the Archive.org fast-start derivative for a requested MP4, if one exists.
 * Only the matching .ia.mp4 sibling is eligible; lower-resolution _512kb files
 * are deliberately not substituted for the requested video.
 */
export function getArchiveFastStartAlternative(files = [], requestedFileName = '') {
  const requested = String(requestedFileName || '').replace(/\\/g, '/').toLowerCase();
  if (!requested || /\.ia\.mp4$/i.test(requested) || !/\.mp4$/i.test(requested)) return null;

  const expected = requested.replace(/\.mp4$/i, '.ia.mp4');
  return (Array.isArray(files) ? files : []).find(file =>
    file &&
    typeof file.name === 'string' &&
    file.name.length < 500 &&
    file.name.replace(/\\/g, '/').toLowerCase() === expected &&
    VIDEO_FILE.test(file.name)
  ) || null;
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


/**
 * Startup watchdog policy for direct-origin playback: try the next Archive
 * storage host, then let the caller use the Archive.org embedded player.
 */
export function getStartupFallbackPlan({ hasNextSource = false } = {}) {
  return hasNextSource ? 'next-source' : 'archive-embed';
}


/** Ignore transient buffering events while the browser is performing a user seek. */
export function shouldRecoverFromBufferWait({ seeking = false, paused = false, readyState = 0, started = false } = {}) {
  return Boolean(started) && !paused && !seeking && readyState < 3;
}


/** The Archive embed is eligible only after every direct MP4 emitted a fatal media error. */
export function shouldRenderArchiveEmbed(failedSourceKeys = [], sourceCount = 0) {
  return Number.isInteger(sourceCount) && sourceCount > 0 &&
    new Set(Array.isArray(failedSourceKeys) ? failedSourceKeys.filter(Boolean) : []).size >= sourceCount;
}
