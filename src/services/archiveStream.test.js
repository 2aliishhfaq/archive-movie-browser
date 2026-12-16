import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ARCHIVE_STREAM_PROXY,
  FMP4_RANGE_CHUNK_BYTES,
  getArchiveStreamUrl,
  getArchiveDownloadUrl,
  getArchiveMovieDownloadUrl,
  getArchiveMovieDirectDownloadUrl,
  isArchiveDownloadUrl,
  isFmp4FileName,
} from './archiveStream.js';

test('branded download page opens in a new tab without exposing the Archive origin', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  const page = await readFile(new URL('../../public/download.html', import.meta.url), 'utf8');
  assert.match(app, /className="download-button" href=\{downloadPageUrl \|\| undefined\} target="_blank" rel="noopener noreferrer"/);
  assert.match(app, /getArchiveMovieDownloadUrl\(selected\.id, selectedEpisodeIndex, downloadFileName\)/);
  assert.match(page, /archive-movie-proxy\.2aliishhfaq\.workers\.dev\/download/);
  assert.doesNotMatch(page, /https:\/\/archive\.org/);
});

test('uses the proven eight MiB range block size after the startup block', () => {
  assert.equal(FMP4_RANGE_CHUNK_BYTES, 8 * 1024 * 1024);
});

test('routes Archive.org MP4 files through the range-aware stream proxy', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0';
  const result = new URL(getArchiveStreamUrl(source));
  assert.equal(result.origin, ARCHIVE_STREAM_PROXY);
  assert.equal(result.pathname, '/stream');
  assert.equal(result.searchParams.get('url'), source);
});

test('supports Archive.org storage subdomains and preserves encoded filenames', () => {
  const source = 'https://ia800504.us.archive.org/12/items/example/a%20movie.mp4';
  const result = new URL(getArchiveStreamUrl(source));
  assert.equal(result.pathname, '/stream');
  assert.equal(result.searchParams.get('url'), source);
});

test('does not proxy non-Archive, insecure, non-download, or non-MP4 URLs', () => {
  for (const source of [
    'https://example.com/video.mp4',
    'http://archive.org/download/id/video.mp4',
    'https://notarchive.org/download/id/video.mp4',
    'https://archive.org.evil.test/download/id/video.mp4',
    'https://archive.org/details/id',
    'https://archive.org/download/id/video.webm',
  ]) assert.equal(getArchiveStreamUrl(source), source);
});

test('recognizes MP4-family filenames only', () => {
  assert.equal(isFmp4FileName('video.mp4'), true);
  assert.equal(isFmp4FileName('video.ia.mp4'), true);
  assert.equal(isFmp4FileName('folder/video.m4v'), true);
  assert.equal(isFmp4FileName('video.webm'), false);
  assert.equal(isFmp4FileName('video.ogv'), false);
  assert.equal(isFmp4FileName('video.m3u8'), false);
});

test('keeps Archive.org downloads direct with the origin attachment flag', () => {
  const source = 'https://archive.org/download/example-film/feature.mp4?download=0';
  const result = new URL(getArchiveDownloadUrl(source));
  assert.equal(result.origin, 'https://archive.org');
  assert.equal(result.searchParams.get('download'), '1');
  assert.equal(isArchiveDownloadUrl(result.toString()), true);
});

test('rejects unsafe or malformed download URLs', () => {
  assert.equal(getArchiveDownloadUrl('http://archive.org/download/id/movie.mp4'), 'http://archive.org/download/id/movie.mp4');
  assert.equal(getArchiveDownloadUrl('not a URL'), '');
  assert.equal(isArchiveDownloadUrl('https://archive.org.evil.test/download/id/movie.mp4'), false);
});


test('download action opens the ReelBox branded download page', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /const downloadEndpoint = getArchiveMovieDownloadUrl\(selected\.id, selectedEpisodeIndex, downloadFileName\)/);
  assert.match(app, /download\.html\?' \+ new URLSearchParams/);
  assert.match(app, /target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(app, /getArchiveMovieDirectDownloadUrl\(selectedVideoLink, downloadFileName\)/);
});

test('movie downloads point directly to the canonical Archive.org MP4 attachment URL', () => {
  const result = new URL(getArchiveMovieDirectDownloadUrl(
    'https://archive.org/details/example-film',
    'Season 1/episode 02.ia.mp4'
  ));
  assert.equal(result.origin, 'https://archive.org');
  assert.equal(result.pathname, '/download/example-film/Season%201/episode%2002.ia.mp4');
  assert.equal(result.searchParams.get('download'), '1');
});

test('movie download can derive its MP4 filename from the published Archive download URL', () => {
  const result = new URL(getArchiveMovieDirectDownloadUrl(
    'https://archive.org/download/example-film/feature%20cut.mp4'
  ));
  assert.equal(result.origin, 'https://archive.org');
  assert.equal(result.pathname, '/download/example-film/feature%20cut.mp4');
  assert.equal(result.searchParams.get('download'), '1');
});

test('direct Archive download rejects unsafe hosts, path traversal, and non-MP4 files', () => {
  for (const [source, file] of [
    ['https://example.com/details/example', 'movie.mp4'],
    ['http://archive.org/details/example', 'movie.mp4'],
    ['https://archive.org.evil.test/details/example', 'movie.mp4'],
    ['https://archive.org/details/example', '../private.mp4'],
    ['https://archive.org/details/example', 'folder/../../private.mp4'],
    ['https://archive.org/details/example', 'movie.mkv'],
    ['https://archive.org/details/example', ''],
  ]) assert.equal(getArchiveMovieDirectDownloadUrl(source, file), '');
});

test('player download link uses the Worker-backed ReelBox download page', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /getArchiveMovieDownloadUrl\(selected\.id, selectedEpisodeIndex, downloadFileName\)/);
  assert.match(app, /href=\{downloadPageUrl \|\| undefined\}/);
  assert.doesNotMatch(app, /getArchiveMovieDirectDownloadUrl\(selectedVideoLink, downloadFileName\)/);
});

test('legacy Archive download helper adds the origin attachment flag for compatibility', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0&source=reelbox';
  const result = new URL(getArchiveDownloadUrl(source));
  assert.equal(result.pathname, '/download/example-film/feature.ia.mp4');
  assert.equal(result.searchParams.get('download'), '1');
  assert.equal(result.searchParams.get('source'), 'reelbox');
});


test('download action exposes only a ReelBox Worker URL and a numeric published movie id', async () => {
  const source = 'https://archive.org/download/private-film/feature.ia.mp4';
  const result = new URL(getArchiveMovieDownloadUrl('59', 2));
  assert.equal(result.origin, ARCHIVE_STREAM_PROXY);
  assert.equal(result.pathname, '/download');
  assert.equal(result.searchParams.get('id'), '59');
  assert.equal(result.searchParams.get('episode'), '2');
  assert.equal(result.searchParams.has('url'), false);
  assert.equal(result.toString().includes(source), false);
});

test('download URL rejects non-database ids and invalid episode indexes', () => {
  for (const [id, episode] of [['archive-private', 0], ['59', -1], ['59', 40], ['59', 1.5], ['', 0]]) {
    assert.equal(getArchiveMovieDownloadUrl(id, episode), '');
  }
});


test('private download URL can select a nested Archive episode filename without exposing the Archive host', () => {
  const result = new URL(getArchiveMovieDownloadUrl('59', 0, 'Season 1/episode 02.ia.mp4'));
  assert.equal(result.searchParams.get('id'), '59');
  assert.equal(result.searchParams.get('episode'), '0');
  assert.equal(result.searchParams.get('file'), 'Season 1/episode 02.ia.mp4');
  assert.equal(result.hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(result.searchParams.has('url'), false);
});

test('private download URL rejects path traversal and non-video filenames', () => {
  assert.equal(getArchiveMovieDownloadUrl('59', 0, '../private.mp4'), '');
  assert.equal(getArchiveMovieDownloadUrl('59', 0, 'Season 1/../../private.mp4'), '');
  assert.equal(getArchiveMovieDownloadUrl('59', 0, 'movie.mkv'), '');
});

test('download instructions describe the new branded ReelBox page', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /A secure ReelBox download page will open in a new tab\./);
});

test('player streams MP4 directly from Archive.org and keeps downloads on the private Worker route', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /<source src=\{activeVideoSource\.url\} type="video\/mp4" \/>/);
  assert.doesNotMatch(app, /getArchiveStreamUrl\(activeVideoSource\.url\)/);
  assert.doesNotMatch(app, /getArchiveMovieDirectDownloadUrl\(selectedVideoLink, downloadFileName\)/);
  assert.match(app, /getArchiveMovieDownloadUrl\(selected\.id, selectedEpisodeIndex, downloadFileName\)/);
  assert.match(app, /href=\{downloadPageUrl \|\| undefined\}/);
  assert.match(app, /download\.html\?' \+ new URLSearchParams/);
  assert.doesNotMatch(app, /href=\{selectedVideoLink\}/);
  assert.doesNotMatch(app, /href=\{selected\.movie_link\}/);
  assert.doesNotMatch(app, /href=\{activeVideoSource\.url\}/);
});
