import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildArchivePlaybackSources,
  rankArchiveDatanodeSources,
  getArchiveDatanodeSources,
  getArchiveDirectDownloadUrl,
  getArchiveItemFileName,
  getArchiveItemIdentifier,
  isFastStartArchiveFileName,
  getArchiveVideoCandidates,
  getArchivePlaybackFileCandidates,
  getAdaptivePlaybackRecoveryDelays,
  getFailoverResumeTime,
  groupArchiveSeasons,
} from './archivePlayback.js';

test('extracts identifiers only from HTTPS Internet Archive item URLs', () => {
  assert.equal(getArchiveItemIdentifier('https://archive.org/details/series_item'), 'series_item');
  assert.equal(getArchiveItemIdentifier('https://ia801.us.archive.org/download/series_item/S01E01.mp4'), 'series_item');
  assert.equal(getArchiveItemIdentifier('https://example.com/download/series_item/a.mp4'), null);
  assert.equal(getArchiveItemIdentifier('http://archive.org/details/series_item'), null);
});

test('extracts nested file names from Archive download links without losing spaces', () => {
  assert.equal(getArchiveItemFileName('https://archive.org/download/series_item/Season%201/Episode%2001%20-%20A%20%26%20B.ia.mp4?download=0'), 'Season 1/Episode 01 - A & B.ia.mp4');
  assert.equal(getArchiveItemFileName('https://example.com/download/series_item/S01E01.mp4'), null);
});

test('builds a canonical one-click Archive download URL for the selected video file', () => {
  assert.equal(
    getArchiveDirectDownloadUrl('https://archive.org/details/series_item', 'Season 1/Episode 01 - A & B.ia.mp4'),
    'https://archive.org/download/series_item/Season%201/Episode%2001%20-%20A%20%26%20B.ia.mp4'
  );
  assert.equal(
    getArchiveDirectDownloadUrl('https://ia800504.us.archive.org/12/items/series_item/Episode%2001.mp4', 'Episode 01.mp4'),
    'https://archive.org/download/series_item/Episode%2001.mp4'
  );
  assert.equal(
    getArchiveDirectDownloadUrl('https://archive.org/download/series_item/Movie%20Name.mp4'),
    'https://archive.org/download/series_item/Movie%20Name.mp4'
  );
});

test('rejects unsafe or non-video direct download targets', () => {
  assert.equal(getArchiveDirectDownloadUrl('https://example.com/download/series_item/a.mp4', 'a.mp4'), '');
  assert.equal(getArchiveDirectDownloadUrl('https://archive.org/details/series_item', '../private.mp4'), '');
  assert.equal(getArchiveDirectDownloadUrl('https://archive.org/details/series_item', 'poster.jpg'), '');
  assert.equal(getArchiveDirectDownloadUrl('https://archive.org/details/not an identifier', 'a.mp4'), '');
});

test('recognizes fast-start Archive derivatives by decoded filename, not URL text', () => {
  assert.equal(isFastStartArchiveFileName('Film.ia.mp4'), true);
  assert.equal(isFastStartArchiveFileName('Season 1/Film.IA.MP4'), true);
  assert.equal(isFastStartArchiveFileName('Film_512kb.mp4'), true);
  assert.equal(isFastStartArchiveFileName('Film.mp4'), false);
  assert.equal(isFastStartArchiveFileName('Film.ia.mp4?download=1'), true);
  assert.equal(isFastStartArchiveFileName('Film.ia.mp4.exe'), false);
});

test('keeps the playback position when a source fails over, clamped to the new file', () => {
  assert.equal(getFailoverResumeTime(125.8, 600), 125.8);
  assert.equal(getFailoverResumeTime(125.8, 100), 99);
  assert.equal(getFailoverResumeTime(125.8, 0), 125.8);
  assert.equal(getFailoverResumeTime(0, 600), 0);
  assert.equal(getFailoverResumeTime(-1, 600), 0);
  assert.equal(getFailoverResumeTime(Number.NaN, 600), 0);
});

test('ranks browser-compatible Archive files with the fast-start derivative first', () => {
  const files = [
    { name: 'film.mp4', format: 'MPEG4', size: '9000' },
    { name: 'film.ia.mp4', format: 'MPEG4', size: '7000' },
    { name: 'film.webm', format: 'VP9', size: '8000' },
  ];
  assert.deepEqual(getArchiveVideoCandidates(files).map(file => file.name), ['film.ia.mp4', 'film.mp4']);
});

test('prioritizes the matching 512kb movie derivative on constrained connections only', () => {
  const files = [
    { name: 'Feature.ia.mp4', format: 'MPEG4', size: '900000000' },
    { name: 'Feature_512kb.mp4', format: '512Kb MPEG4', size: '90000000' },
    { name: 'Trailer_512kb.mp4', format: '512Kb MPEG4', size: '10000000' },
  ];
  assert.deepEqual(
    getArchivePlaybackFileCandidates(files, { preferLowBandwidth: true }).map(file => file.name),
    ['Feature_512kb.mp4', 'Feature.ia.mp4']
  );
  assert.equal(
    getArchivePlaybackFileCandidates(files, { preferLowBandwidth: false })[0].name,
    'Feature.ia.mp4'
  );
});

test('uses conservative startup and stall recovery budgets for slow network hints', () => {
  assert.deepEqual(getAdaptivePlaybackRecoveryDelays({ effectiveType: 'slow-2g' }), {
    startup: 24000, stall: 28000,
  });
  assert.deepEqual(getAdaptivePlaybackRecoveryDelays({ effectiveType: '2g' }), {
    startup: 20000, stall: 24000,
  });
  assert.deepEqual(getAdaptivePlaybackRecoveryDelays({ effectiveType: '3g' }), {
    startup: 15000, stall: 18000,
  });
  assert.deepEqual(getAdaptivePlaybackRecoveryDelays({ effectiveType: '4g' }), {
    startup: 12000, stall: 12000,
  });
  assert.deepEqual(getAdaptivePlaybackRecoveryDelays({ downlink: 0.5 }), {
    startup: 15000, stall: 18000,
  });
});

test('builds safe D1 and D2 direct storage URLs for the same Archive file', () => {
  const metadata = { d1: 'ia600709.us.archive.org', d2: 'ia800709.us.archive.org', dir: '/21/items/ff062013-2026' };
  const sources = buildArchivePlaybackSources(metadata, 'ff062013-2026', 'Season 1/Episode 01 - A & B.mp4');
  assert.deepEqual(sources.map(source => source.server), ['D1', 'D2', 'ARCHIVE']);
  assert.equal(sources[0].url, 'https://ia600709.us.archive.org/21/items/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.equal(sources[1].url, 'https://ia800709.us.archive.org/21/items/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.equal(sources[2].url, 'https://archive.org/download/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
});

test('rejects untrusted datanodes and metadata paths that point at another item', () => {
  assert.deepEqual(getArchiveDatanodeSources({
    d1: 'attacker.example', d2: 'ia800709.us.archive.org', dir: '/21/items/other-item',
  }, 'ff062013-2026', 'film.mp4'), []);
  assert.deepEqual(getArchiveDatanodeSources({
    d1: 'ia600709.us.archive.org', d2: 'ia600709.us.archive.org', dir: '/21/items/ff062013-2026',
  }, 'ff062013-2026', 'film.mp4').map(source => source.server), ['D1']);
});

test('groups episodes into seasons from S01E01, 1x02 and Season folder names', () => {
  const files = [
    { name: 'Show.S01E02.The.Second.mp4', format: 'MPEG4', size: '1000' },
    { name: 'Show.S01E01.Pilot.mp4', format: 'MPEG4', size: '1000' },
    { name: 'Season 2/03 - Finale.mp4', format: 'MPEG4', size: '1000' },
    { name: 'Show.2x01.Return.mp4', format: 'MPEG4', size: '1000' },
    { name: 'feature-film.mp4', format: 'MPEG4', size: '1000' },
    { name: 'poster.jpg', format: 'JPEG', size: '500' },
  ];
  const seasons = groupArchiveSeasons(files);
  assert.deepEqual(seasons.map(season => season.season), [1, 2]);
  assert.deepEqual(seasons[0].episodes.map(episode => [episode.episode, episode.title]), [[1, 'Show Pilot'], [2, 'Show The Second']]);
  assert.deepEqual(seasons[1].episodes.map(episode => episode.episode), [1, 3]);
});

test('prefers the best derivative when Archive has duplicate files for one episode', () => {
  const seasons = groupArchiveSeasons([
    { name: 'S01E01.mp4', format: 'MPEG4', source: 'original', size: '9000' },
    { name: 'S01E01.ia.mp4', format: 'MPEG4', source: 'derivative', size: '5000' },
  ]);
  assert.equal(seasons[0].episodes[0].file, 'S01E01.ia.mp4');
});


test('finds the smaller 512kb H.264 copy belonging to the exact same Archive file path', async () => {
  const { getLowBandwidthArchiveVideoCandidate } = await import('./archivePlayback.js');
  const files = [
    { name: 'Season 1/Film.mp4', format: 'MPEG4', size: '900000000' },
    { name: 'Season 1/Film_512kb.mp4', format: '512Kb MPEG4', size: '90000000' },
    { name: 'Season 1/Film.ia.mp4', format: 'h.264 IA', size: '800000000' },
    { name: 'Season 2/Film_512kb.mp4', format: '512Kb MPEG4', size: '80000000' },
    { name: 'Season 1/Other_512kb.mp4', format: '512Kb MPEG4', size: '70000000' },
  ];
  assert.equal(
    getLowBandwidthArchiveVideoCandidate(files, 'Season 1/Film.ia.mp4')?.name,
    'Season 1/Film_512kb.mp4'
  );
  assert.equal(getLowBandwidthArchiveVideoCandidate(files, 'Season 1/Another.mp4'), null);
  assert.equal(getLowBandwidthArchiveVideoCandidate(files, ''), null);
});

test('uses the smallest matching 512kb rendition when Archive stores duplicates', async () => {
  const { getLowBandwidthArchiveVideoCandidate } = await import('./archivePlayback.js');
  const files = [
    { name: 'film_512kb.mp4', format: 'MPEG4', size: '100000000' },
    { name: 'film.mp4', format: '512Kb MPEG4', size: '70000000' },
  ];
  assert.equal(getLowBandwidthArchiveVideoCandidate(files, 'film.mp4')?.name, 'film.mp4');
});


test('advances only the currently active MP4 source and preserves its playhead', async () => {
  const { advanceArchivePlaybackSource } = await import('./archivePlayback.js');
  const state = { status: 'ready', index: 0, sources: [{ url: 'edge.mp4' }, { url: 'direct.mp4' }] };
  assert.deepEqual(
    advanceArchivePlaybackSource(state, 'edge.mp4', 125, 600),
    { ...state, index: 1, resumeAt: 125 }
  );
  assert.equal(advanceArchivePlaybackSource(state, 'stale.mp4', 125, 600), state);
});

test('exhausting MP4 alternatives switches to the Archive embed fallback', async () => {
  const { advanceArchivePlaybackSource } = await import('./archivePlayback.js');
  const state = { status: 'ready', index: 1, sources: [{ url: 'edge.mp4' }, { url: 'direct.mp4' }], resumeAt: 40 };
  assert.deepEqual(
    advanceArchivePlaybackSource(state, 'direct.mp4', 125, 100),
    { status: 'fallback', index: 0, sources: [], resumeAt: 0 }
  );
});

test('promotes the fastest successful Archive datanode and retains fallbacks', async () => {
  const sources = [
    { server: 'D1', url: 'https://ia600709.us.archive.org/video.mp4' },
    { server: 'D2', url: 'https://ia800709.us.archive.org/video.mp4' },
    { server: 'ARCHIVE', url: 'https://archive.org/download/item/video.mp4' },
  ];
  const cancelled = [];
  const signals = [];
  const fetchImpl = (url, options) => new Promise((resolve, reject) => {
    const isD2 = url.includes('ia800709');
    assert.equal(options.headers.Range, 'bytes=0-0');
    signals.push(options.signal);
    const timer = setTimeout(() => resolve({
      status: 206,
      body: { cancel: () => { cancelled.push(url); } },
    }), isD2 ? 5 : 30);
    options.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
  const ranked = await rankArchiveDatanodeSources(sources, { fetchImpl, timeoutMs: 100 });
  assert.deepEqual(ranked.map(source => source.server), ['D2', 'D1', 'ARCHIVE']);
  assert.equal(cancelled.length, 1);
  assert.equal(signals.every(signal => signal.aborted), true);
});

test('falls back to original source order when datanode probes fail', async () => {
  const sources = [
    { server: 'D1', url: 'https://ia600709.us.archive.org/video.mp4' },
    { server: 'D2', url: 'https://ia800709.us.archive.org/video.mp4' },
    { server: 'ARCHIVE', url: 'https://archive.org/download/item/video.mp4' },
  ];
  const ranked = await rankArchiveDatanodeSources(sources, {
    fetchImpl: async () => ({ status: 503, body: { cancel: async () => {} } }),
    timeoutMs: 50,
  });
  assert.equal(ranked, sources);
});

test('falls back to original source order when both datanode probes time out', async () => {
  const sources = [
    { server: 'D1', url: 'https://ia600709.us.archive.org/video.mp4' },
    { server: 'D2', url: 'https://ia800709.us.archive.org/video.mp4' },
  ];
  const ranked = await rankArchiveDatanodeSources(sources, {
    fetchImpl: () => new Promise(() => {}),
    timeoutMs: 5,
  });
  assert.equal(ranked, sources);
});

test('does not probe when fewer than two Archive datanodes are available', async () => {
  const sources = [{ server: 'D1', url: 'https://ia600709.us.archive.org/video.mp4' }];
  const ranked = await rankArchiveDatanodeSources(sources, {
    fetchImpl: async () => { throw new Error('should not be called'); },
  });
  assert.equal(ranked, sources);
});
