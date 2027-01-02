import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildArchivePlaybackSources,
  getArchiveFastStartAlternative,
  getArchiveDatanodeSources,
  getArchiveItemFileName,
  getArchiveItemIdentifier,
  isFastStartArchiveFileName,
  getArchiveVideoCandidates,
  getFailoverResumeTime,
  getStartupFallbackPlan,
  groupArchiveSeasons,
  rankArchiveDatanodeSources,
  matchSignedArchivePlaybackSource,
  shouldRecoverFromBufferWait,
  shouldRenderArchiveEmbed,
  isBrowserPlayableArchiveFileName,
} from './archivePlayback.js';

test('extracts identifiers only from HTTPS Internet Archive item URLs', () => {
  assert.equal(getArchiveItemIdentifier('https://archive.org/details/series_item'), 'series_item');
  assert.equal(getArchiveItemIdentifier('https://ia801.us.archive.org/download/series_item/S01E01.mp4'), 'series_item');
  assert.equal(getArchiveItemIdentifier('https://ia800504.us.archive.org/12/items/series_item/S01E01.mp4'), 'series_item');
  assert.equal(getArchiveItemIdentifier('https://example.com/download/series_item/a.mp4'), null);
  assert.equal(getArchiveItemIdentifier('http://archive.org/details/series_item'), null);
});

test('extracts nested file names from Archive download links without losing spaces', () => {
  assert.equal(getArchiveItemFileName('https://archive.org/download/series_item/Season%201/Episode%2001%20-%20A%20%26%20B.ia.mp4?download=0'), 'Season 1/Episode 01 - A & B.ia.mp4');
  assert.equal(getArchiveItemFileName('https://ia800504.us.archive.org/12/items/series_item/Season%201/Episode%2001.ia.mp4'), 'Season 1/Episode 01.ia.mp4');
  assert.equal(getArchiveItemFileName('https://example.com/download/series_item/S01E01.mp4'), null);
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


test('selects only the matching fast-start .ia.mp4 sibling for direct MP4 playback', () => {
  const files = [
    { name: 'Season 1/Episode 01.mp4', format: 'MPEG4', size: '9000' },
    { name: 'Season 1/Episode 01.ia.mp4', format: 'MPEG4', size: '7000' },
    { name: 'Season 1/Episode 02.ia.mp4', format: 'MPEG4', size: '7000' },
    { name: 'Season 1/Episode 01_512kb.mp4', format: 'MPEG4', size: '1000' },
  ];
  assert.equal(
    getArchiveFastStartAlternative(files, 'Season 1/Episode 01.mp4')?.name,
    'Season 1/Episode 01.ia.mp4'
  );
  assert.equal(getArchiveFastStartAlternative(files, 'Season 1/Episode 01.ia.mp4'), null);
  assert.equal(getArchiveFastStartAlternative(files, 'Season 1/Episode 03.mp4'), null);
});

test('builds safe D1 and D2 direct storage URLs for the same Archive file', () => {
  const metadata = { d1: 'ia600709.us.archive.org', d2: 'ia800709.us.archive.org', dir: '/21/items/ff062013-2026' };
  const sources = buildArchivePlaybackSources(metadata, 'ff062013-2026', 'Season 1/Episode 01 - A & B.mp4');
  assert.deepEqual(sources.map(source => source.server), ['D1', 'D2', 'ARCHIVE']);
  assert.equal(sources[0].url, 'https://ia600709.us.archive.org/21/items/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.equal(sources[1].url, 'https://ia800709.us.archive.org/21/items/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.equal(sources[2].url, 'https://archive.org/download/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.ok(sources.every(source => source.url.includes('archive.org')));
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



test('startup watchdog advances to another direct Archive host after startup stalls', () => {
  assert.equal(getStartupFallbackPlan({ proxyAttempt: false, hasNextSource: true }), 'next-source');
});

test('startup watchdog falls back to the Archive embed when every MP4 source stalls', () => {
  assert.equal(getStartupFallbackPlan({ proxyAttempt: false, hasNextSource: false }), 'archive-embed');
});


test('keeps every MP4 playback candidate on direct Archive.org storage hosts', () => {
  const sources = buildArchivePlaybackSources(
    { d1: 'ia903203.us.archive.org', d2: 'ia803203.us.archive.org', dir: '/10/items/Balrna2025-video' },
    'Balrna2025-video',
    'Balrna2025.mp4'
  );
  assert.deepEqual(sources.map(source => source.server), ['D1', 'D2', 'ARCHIVE']);
  assert.deepEqual(sources.map(source => new URL(source.url).hostname), [
    'ia903203.us.archive.org',
    'ia803203.us.archive.org',
    'archive.org',
  ]);
  assert.ok(sources.every(source => !source.url.includes('workers.dev')));
});

test('uses Archive embed as the final non-Worker fallback after direct MP4 mirrors fail', () => {
  assert.equal(getStartupFallbackPlan({ hasNextSource: true }), 'next-source');
  assert.equal(getStartupFallbackPlan({ hasNextSource: false }), 'archive-embed');
});


test('ranks successful D1/D2 byte-range probes by response time', async () => {
  const sources = [
    { server: 'D1', fileName: 'film.mp4', url: 'https://ia600709.us.archive.org/21/items/item/film.mp4' },
    { server: 'D2', fileName: 'film.mp4', url: 'https://ia800709.us.archive.org/21/items/item/film.mp4' },
    { server: 'ARCHIVE', fileName: 'film.mp4', url: 'https://archive.org/download/item/film.mp4' },
  ];
  const ranked = await rankArchiveDatanodeSources(sources, {
    timeoutMs: 100,
    fetchImpl: async url => {
      await new Promise(resolve => setTimeout(resolve, url.includes('ia600709') ? 15 : 2));
      return { status: 206, type: 'cors', body: { cancel: async () => {} } };
    },
  });
  assert.deepEqual(ranked.map(source => source.server), ['D2', 'D1', 'ARCHIVE']);
});

test('matches signed Worker tickets by D1/D2 identity after source ranking changes order', () => {
  const unsigned = [
    { server: 'D2', fileName: 'film.ia.mp4', url: 'https://ia800709.us.archive.org/21/items/item/film.ia.mp4' },
    { server: 'D1', fileName: 'film.ia.mp4', url: 'https://ia600709.us.archive.org/21/items/item/film.ia.mp4' },
  ];
  const signed = [
    { server: 'D1', fileName: 'film.ia.mp4', url: 'https://worker.example/stream/signed-d1' },
    { server: 'D2', fileName: 'film.ia.mp4', url: 'https://worker.example/stream/signed-d2' },
  ];
  assert.equal(matchSignedArchivePlaybackSource(unsigned[0], signed).url, signed[1].url);
  assert.equal(matchSignedArchivePlaybackSource(unsigned[1], signed).url, signed[0].url);
  assert.equal(matchSignedArchivePlaybackSource({ server: 'D3', fileName: 'film.ia.mp4' }, signed), null);
});

test('preserves original order when probes fail or are unreadable', async () => {
  const sources = [
    { server: 'D1', url: 'https://ia600709.us.archive.org/21/items/item/film.mp4' },
    { server: 'D2', url: 'https://ia800709.us.archive.org/21/items/item/film.mp4' },
    { server: 'ARCHIVE', url: 'https://archive.org/download/item/film.mp4' },
  ];
  const ranked = await rankArchiveDatanodeSources(sources, {
    fetchImpl: async () => ({ status: 0, type: 'opaque' }),
  });
  assert.deepEqual(ranked, sources);
});

test('never probes signed Worker URLs', async () => {
  const sources = [
    { server: 'D1', url: 'https://ia600709.us.archive.org/21/items/item/film.mp4' },
    { server: 'WORKER', url: 'https://archive-movie-proxy.2aliishhfaq.workers.dev/stream/signed-token' },
  ];
  let calls = 0;
  const ranked = await rankArchiveDatanodeSources(sources, {
    fetchImpl: async () => { calls += 1; throw new Error('offline'); },
  });
  assert.equal(calls, 0);
  assert.deepEqual(ranked, sources);
});


test('does not treat native timeline seeking as a stalled stream or trigger mirror failover', () => {
  assert.equal(shouldRecoverFromBufferWait({ seeking: true, paused: false, readyState: 1, started: true }), false);
  assert.equal(shouldRecoverFromBufferWait({ seeking: false, paused: false, readyState: 1, started: true }), true);
  assert.equal(shouldRecoverFromBufferWait({ seeking: false, paused: true, readyState: 1, started: true }), false);
  assert.equal(shouldRecoverFromBufferWait({ seeking: false, paused: false, readyState: 3, started: true }), false);
});


test('Archive embed requires fatal errors from every direct MP4 source', () => {
  assert.equal(shouldRenderArchiveEmbed([], 3), false);
  assert.equal(shouldRenderArchiveEmbed(['D1'], 3), false);
  assert.equal(shouldRenderArchiveEmbed(['D1', 'D2'], 3), false);
  assert.equal(shouldRenderArchiveEmbed(['D1', 'D2', 'ARCHIVE'], 3), true);
  assert.equal(shouldRenderArchiveEmbed(['D1', 'D1', 'D2'], 3), false);
});


test('matches signed tickets when a direct source omitted fileName', () => {
  const unsigned = {
    server: 'ARCHIVE',
    url: 'https://archive.org/download/odyssey-2026/The%20Odyssey%202026.ia.mp4',
  };
  const signed = [{
    server: 'ARCHIVE',
    fileName: 'The Odyssey 2026.ia.mp4',
    url: 'https://archive-movie-proxy.example/stream/signed',
  }];
  assert.equal(matchSignedArchivePlaybackSource(unsigned, signed), signed[0]);
});

test('canonical Archive filename matching decodes spaces and special characters exactly once', () => {
  const unsigned = {
    server: 'D1',
    url: 'https://ia800504.us.archive.org/12/items/odyssey/The%20Odyssey%20%26%20Beyond.ia.mp4',
  };
  const signed = [{
    server: 'd1',
    fileName: 'The Odyssey & Beyond.ia.mp4',
    url: 'https://archive-movie-proxy.example/stream/signed',
  }];
  assert.equal(matchSignedArchivePlaybackSource(unsigned, signed), signed[0]);
});

test('identifies browser-playable MP4 family and flags MKV/AVI for Archive embed or download', () => {
  for (const name of ['The Odyssey 2026.mp4', 'The Odyssey 2026.ia.mp4', 'The Odyssey.m4v', 'The Odyssey.mpeg4']) {
    assert.equal(isBrowserPlayableArchiveFileName(name), true);
  }
  for (const name of ['The Odyssey 2026.mkv', 'The Odyssey 2026.avi', 'The Odyssey 2026.webm']) {
    assert.equal(isBrowserPlayableArchiveFileName(name), false);
  }
});


test('three consecutive fatal MP4 errors advance D1 to D2 to Archive then enable embed fallback', () => {
  const sourceKeys = ['signed-d1', 'signed-d2', 'signed-archive'];
  let failed = [];
  let status = 'ready';
  let index = 0;
  sourceKeys.forEach((key, position) => {
    failed = [...failed, key];
    if (position + 1 < sourceKeys.length) {
      index = position + 1;
    } else if (shouldRenderArchiveEmbed(failed, sourceKeys.length)) {
      status = 'fallback';
    }
  });
  assert.deepEqual(failed, sourceKeys);
  assert.equal(index, 2);
  assert.equal(status, 'fallback');
});
