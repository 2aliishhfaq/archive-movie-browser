import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildArchivePlaybackSources,
  buildArchiveWorkerFallback,
  getArchiveFastStartAlternative,
  getArchiveDatanodeSources,
  getArchiveItemFileName,
  getArchiveItemIdentifier,
  isFastStartArchiveFileName,
  getArchiveVideoCandidates,
  getFailoverResumeTime,
  getStartupFallbackPlan,
  groupArchiveSeasons,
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
  assert.deepEqual(sources.map(source => source.server), ['D1', 'D2', 'ARCHIVE', 'WORKER']);
  assert.equal(sources[0].url, 'https://ia600709.us.archive.org/21/items/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.equal(sources[1].url, 'https://ia800709.us.archive.org/21/items/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  assert.equal(sources[2].url, 'https://archive.org/download/ff062013-2026/Season%201/Episode%2001%20-%20A%20%26%20B.mp4');
  const workerUrl = new URL(sources[3].url);
  assert.equal(workerUrl.hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(workerUrl.pathname, '/stream');
  assert.equal(workerUrl.searchParams.get('url'), sources[2].url);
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


test('creates one range-aware Worker fallback only for allowed Archive MP4 URLs', () => {
  const fallback = buildArchiveWorkerFallback(
    'https://archive.org/download/example-film/feature.mp4',
    'feature.mp4'
  );
  assert.equal(fallback.server, 'WORKER');
  assert.equal(fallback.fileName, 'feature.mp4');
  const url = new URL(fallback.url);
  assert.equal(url.hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(url.pathname, '/stream');
  assert.equal(url.searchParams.get('url'), 'https://archive.org/download/example-film/feature.mp4');
  assert.equal(buildArchiveWorkerFallback('https://example.com/video.mp4'), null);
  assert.equal(buildArchiveWorkerFallback('https://archive.org/details/example-film'), null);
});
