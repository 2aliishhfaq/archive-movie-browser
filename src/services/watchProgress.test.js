import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WATCH_PROGRESS_MAX_RECORDS,
  WATCH_PROGRESS_STORAGE_KEY,
  clearWatchProgress,
  createWatchProgressId,
  formatWatchTime,
  readWatchProgress,
  saveWatchProgress,
} from './watchProgress.js';

function withWindow(value, run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value });
  try { run(); }
  finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  }
}

function storageWindow() {
  const values = new Map();
  return {
    values,
    window: { localStorage: {
      getItem: key => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    } },
  };
}

test('creates stable watch-progress keys per movie and exact episode file', () => {
  const first = createWatchProgressId({
    movieId: 42, source: 'https://archive.org/details/series',
    fileName: 'Season 1/Episode 01.ia.mp4', episodeIndex: 0,
  });
  const same = createWatchProgressId({
    movieId: 42, source: 'https://archive.org/details/series',
    fileName: 'Season 1/Episode 01.ia.mp4', episodeIndex: 0,
  });
  const nextEpisode = createWatchProgressId({
    movieId: 42, source: 'https://archive.org/details/series',
    fileName: 'Season 1/Episode 02.ia.mp4', episodeIndex: 1,
  });
  assert.equal(first, same);
  assert.notEqual(first, nextEpisode);
  const alternateEncode = createWatchProgressId({
    movieId: 42, source: 'https://archive.org/details/series',
    fileName: 'Season 1/Episode 01_512kb.mp4', episodeIndex: 0,
  });
  assert.equal(first, alternateEncode, 'different encodes of the same episode share one resume point');
});

test('stores, reads and clears a local playback checkpoint', () => {
  const { window, values } = storageWindow();
  withWindow(window, () => {
    assert.equal(saveWatchProgress('movie|episode-1', 125.5, 600, 1000), true);
    assert.deepEqual(readWatchProgress('movie|episode-1', 2000), {
      position: 125.5, duration: 600, updatedAt: 1000,
    });
    assert.equal(clearWatchProgress('movie|episode-1'), true);
    assert.equal(readWatchProgress('movie|episode-1', 2000), null);
    assert.equal(values.has(WATCH_PROGRESS_STORAGE_KEY), false);
  });
});

test('does not create a resume point at the beginning or after the video is completed', () => {
  const { window, values } = storageWindow();
  withWindow(window, () => {
    saveWatchProgress('movie', 90, 600, 1000);
    assert.equal(saveWatchProgress('movie', 2, 600, 2000), false);
    assert.equal(readWatchProgress('movie', 2000), null);
    saveWatchProgress('movie', 90, 600, 3000);
    assert.equal(saveWatchProgress('movie', 570, 600, 4000), false);
    assert.equal(readWatchProgress('movie', 4000), null);
    assert.equal(values.has(WATCH_PROGRESS_STORAGE_KEY), false);
  });
});

test('expires stale checkpoints and rejects malformed records', () => {
  const { window, values } = storageWindow();
  withWindow(window, () => {
    values.set(WATCH_PROGRESS_STORAGE_KEY, JSON.stringify({
      stale: { position: 120, duration: 600, updatedAt: 1 },
      malformed: { position: 'bad', duration: 600, updatedAt: 1000 },
    }));
    assert.equal(readWatchProgress('stale', 200 * 24 * 60 * 60 * 1000), null);
    assert.equal(readWatchProgress('malformed', 1000), null);
  });
});

test('keeps the newest 80 checkpoints to bound local cache usage', () => {
  const { window } = storageWindow();
  withWindow(window, () => {
    for (let index = 0; index < WATCH_PROGRESS_MAX_RECORDS + 10; index += 1) {
      saveWatchProgress('movie-' + index, 30, 600, 1000 + index);
    }
    const stored = JSON.parse(window.localStorage.getItem(WATCH_PROGRESS_STORAGE_KEY));
    assert.equal(Object.keys(stored).length, WATCH_PROGRESS_MAX_RECORDS);
    assert.equal(stored['movie-89'].position, 30);
    assert.equal(stored['movie-0'], undefined);
  });
});

test('formats resume positions for display', () => {
  assert.equal(formatWatchTime(0), '0:00');
  assert.equal(formatWatchTime(75), '1:15');
  assert.equal(formatWatchTime(3661), '1:01:01');
});

test('storage denial never crashes the player progress helpers', () => {
  const blocked = {};
  Object.defineProperty(blocked, 'localStorage', { get() { throw new Error('storage denied'); } });
  withWindow(blocked, () => {
    assert.equal(saveWatchProgress('movie', 30, 600), false);
    assert.equal(readWatchProgress('movie'), null);
    assert.equal(clearWatchProgress('movie'), false);
  });
});
