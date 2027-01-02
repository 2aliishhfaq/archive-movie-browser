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
    const itemsIndex = parts.indexOf('items');
    const identifier = ['download', 'details', 'embed'].includes(parts[0])
      ? parts[1]
      : itemsIndex >= 0 ? parts[itemsIndex + 1] : null;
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
    const downloadIndex = parts.indexOf('download');
    const itemsIndex = parts.indexOf('items');
    const fileParts = downloadIndex === 0 && SAFE_IDENTIFIER.test(parts[1] || '')
      ? parts.slice(2)
      : itemsIndex >= 0 && SAFE_IDENTIFIER.test(parts[itemsIndex + 1] || '')
        ? parts.slice(itemsIndex + 2)
        : [];
    if (!fileParts.length) return null;
    return fileParts.map(part => decodeURIComponent(part)).join('/');
  } catch {
    return null;
  }
}

/**
 * Canonicalize the active movie/episode to a direct Archive.org attachment URL.
 * Large media bytes bypass the Worker and do not consume its bandwidth quota.
 */
export function getArchiveDirectDownloadUrl(source, fileName = '') {
  const identifier = getArchiveItemIdentifier(source);
  if (!identifier) return '';
  const candidate = typeof fileName === 'string' && fileName.trim()
    ? fileName.trim()
    : getArchiveItemFileName(source);
  if (!candidate || candidate.length > 500 || candidate.startsWith('/') || candidate.includes('\\')) return '';
  const segments = candidate.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes('\\') ||
    [...segment].some(character => { const code = character.charCodeAt(0); return code < 32 || code === 127; })) ||
    !VIDEO_FILE.test(candidate)) return '';
  const path = segments.map(segment => encodeURIComponent(segment)).join('/');
  const archiveUrl = 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' + path;
  // Use Archive.org's canonical /download endpoint for the file transfer.
  // Its download response supplies the attachment disposition; keeping the large
  // file off the Worker avoids an extra proxy hop and Worker request/quota usage.
  return archiveUrl;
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


/** Select the same film's low-bitrate derivative first on constrained links. */
export function getArchivePlaybackFileCandidates(files = [], { preferLowBandwidth = false, limit = 4 } = {}) {
  const allCandidates = getArchiveVideoCandidates(files);
  const primaryFile = allCandidates[0] || null;
  const lowBandwidthFile = preferLowBandwidth && primaryFile
    ? getLowBandwidthArchiveVideoCandidate(files, primaryFile.name)
    : null;
  // On constrained links, use only the matching low-bitrate copy plus the primary
  // encode as fallback. Do not guess among unrelated small files or trailers.
  const ordered = preferLowBandwidth
    ? [...(lowBandwidthFile ? [lowBandwidthFile] : []), ...(primaryFile ? [primaryFile] : [])]
    : allCandidates.filter(file => !/_512kb\.(?:mp4|m4v|mpeg4)$/i.test(file.name));
  const seen = new Set();
  return ordered.filter(file => {
    if (!file?.name || seen.has(file.name)) return false;
    seen.add(file.name);
    return true;
  }).slice(0, Math.max(1, Math.min(10, Number(limit) || 4)));
}
/** Recovery budgets tuned to browser network hints, with safe defaults. */
export function getAdaptivePlaybackRecoveryDelays(connection = {}) {
  const type = String(connection?.effectiveType || '').toLowerCase();
  const downlink = Number(connection?.downlink);
  if (type === 'slow-2g') return { startup: 24_000, stall: 28_000 };
  if (type === '2g') return { startup: 20_000, stall: 24_000 };
  if (type === '3g' || (Number.isFinite(downlink) && downlink > 0 && downlink < 1)) {
    return { startup: 15_000, stall: 18_000 };
  }
  return { startup: 12_000, stall: 12_000 };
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
 * Race Archive's two storage nodes with a one-byte range request.
 * The winning node is promoted; every other source remains available as fallback.
 */
export async function rankArchiveDatanodeSources(sources, {
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!Array.isArray(sources) || typeof fetchImpl !== 'function') return sources;
  const datanodes = sources.filter(source =>
    source?.server === 'D1' || source?.server === 'D2'
  );
  if (datanodes.length < 2) return sources;

  const controllers = datanodes.map(() => new AbortController());
  let timeoutId;
  try {
    const probes = datanodes.map((source, index) =>
      fetchImpl(source.url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        cache: 'no-store',
        signal: controllers[index].signal,
      }).then(async response => {
        const successfulRange = response?.status === 206 || response?.status === 200;
        try { await response?.body?.cancel?.(); } catch { /* Probe cleanup only. */ }
        if (!successfulRange) throw new Error('Archive datanode probe failed');
        return source;
      })
    );
    const winner = await Promise.race([
      Promise.any(probes),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Archive datanode probe timed out')), timeoutMs);
      }),
    ]);
    return [winner, ...sources.filter(source => source !== winner)];
  } catch {
    return sources;
  } finally {
    clearTimeout(timeoutId);
    controllers.forEach(controller => controller.abort());
  }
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
