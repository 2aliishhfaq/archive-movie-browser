import { readLocalStorage, writeLocalStorage, removeLocalStorage } from './safeStorage.js';
import { getArchiveItemFileName, getArchiveItemIdentifier } from './archivePlayback.js';

export const WATCH_PROGRESS_STORAGE_KEY = 'reelbox-watch-progress:v1';
export const WATCH_PROGRESS_MAX_RECORDS = 80;
export const WATCH_PROGRESS_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const MIN_RESUME_SECONDS = 5;
const COMPLETION_RATIO = 0.95;

function readRecords() {
  const raw = readLocalStorage(WATCH_PROGRESS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Build a stable per-browser key for one movie/episode.
 * Archive item + exact file path take precedence; the app movie id and episode index
 * keep non-Archive links and unresolved links isolated as well.
 */
export function createWatchProgressId({
  movieId,
  movieTitle,
  source,
  fileName,
  episodeIndex = 0,
} = {}) {
  const archiveId = getArchiveItemIdentifier(source);
  const archiveFile = fileName || getArchiveItemFileName(source);
  const episodeFallback = 'episode-' + (Math.max(0, Number(episodeIndex) || 0) + 1);
  // Different Archive encodes (.ia.mp4 / _512kb.mp4 / .mp4) are the same episode.
  const canonicalFile = String(archiveFile || episodeFallback)
    .replace(/\\\\/g, '/')
    .split('/')
    .map(part => part.toLowerCase())
    .join('/')
    .replace(/(?:\\.ia)?\\.(?:mp4|m4v|mpeg4)$/i, '')
    .replace(/_512kb$/i, '');
  const movieKey = String(movieId || movieTitle || archiveId || source || 'movie').trim().toLowerCase();
  const mediaKey = archiveId
    ? archiveId.toLowerCase() + ':' + canonicalFile
    : canonicalFile;
  return [movieKey, mediaKey].join('|').slice(0, 900);
}

export function readWatchProgress(progressId, now = Date.now()) {
  if (typeof progressId !== 'string' || !progressId) return null;
  const records = readRecords();
  const record = records[progressId];
  if (!record || typeof record !== 'object') return null;
  const position = Number(record.position);
  const duration = Number(record.duration);
  const updatedAt = Number(record.updatedAt);
  if (!Number.isFinite(position) || position < MIN_RESUME_SECONDS ||
      !Number.isFinite(duration) || duration <= 0 ||
      !Number.isFinite(updatedAt) || updatedAt > now + 60_000) {
    delete records[progressId];
    writeLocalStorage(WATCH_PROGRESS_STORAGE_KEY, JSON.stringify(records));
    return null;
  }
  if (now - updatedAt > WATCH_PROGRESS_MAX_AGE_MS || position / duration >= COMPLETION_RATIO) {
    delete records[progressId];
    if (Object.keys(records).length) writeLocalStorage(WATCH_PROGRESS_STORAGE_KEY, JSON.stringify(records));
    else removeLocalStorage(WATCH_PROGRESS_STORAGE_KEY);
    return null;
  }
  return { position, duration, updatedAt };
}

/**
 * Save a playback checkpoint locally. Completed items and restarts remove their
 * checkpoint so a finished film does not keep offering an obsolete resume point.
 */
export function saveWatchProgress(progressId, position, duration, now = Date.now()) {
  if (typeof progressId !== 'string' || !progressId) return false;
  const current = Number(position);
  const length = Number(duration);
  if (!Number.isFinite(current) || !Number.isFinite(length) || length <= 0 || current < 0) return false;

  const records = readRecords();
  if (current < MIN_RESUME_SECONDS || current / length >= COMPLETION_RATIO) {
    delete records[progressId];
    if (Object.keys(records).length) writeLocalStorage(WATCH_PROGRESS_STORAGE_KEY, JSON.stringify(records));
    else removeLocalStorage(WATCH_PROGRESS_STORAGE_KEY);
    return false;
  }

  records[progressId] = {
    position: Math.min(current, Math.max(0, length - 1)),
    duration: length,
    updatedAt: now,
  };
  const ordered = Object.entries(records)
    .filter(([, record]) => Number.isFinite(Number(record?.updatedAt)) && now - Number(record.updatedAt) <= WATCH_PROGRESS_MAX_AGE_MS)
    .sort((left, right) => Number(right[1].updatedAt) - Number(left[1].updatedAt))
    .slice(0, WATCH_PROGRESS_MAX_RECORDS);
  const compacted = Object.fromEntries(ordered);
  return writeLocalStorage(WATCH_PROGRESS_STORAGE_KEY, JSON.stringify(compacted));
}

export function clearWatchProgress(progressId) {
  if (typeof progressId !== 'string' || !progressId) return false;
  const records = readRecords();
  if (!Object.prototype.hasOwnProperty.call(records, progressId)) {
    return Object.keys(records).length ? true : removeLocalStorage(WATCH_PROGRESS_STORAGE_KEY);
  }
  delete records[progressId];
  if (Object.keys(records).length) return writeLocalStorage(WATCH_PROGRESS_STORAGE_KEY, JSON.stringify(records));
  return removeLocalStorage(WATCH_PROGRESS_STORAGE_KEY);
}

export function formatWatchTime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const remainder = value % 60;
  return hours > 0
    ? hours + ':' + String(minutes).padStart(2, '0') + ':' + String(remainder).padStart(2, '0')
    : minutes + ':' + String(remainder).padStart(2, '0');
}
