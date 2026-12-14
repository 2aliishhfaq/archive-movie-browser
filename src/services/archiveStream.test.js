import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ARCHIVE_STREAM_PROXY,
  FMP4_RANGE_CHUNK_BYTES,
  getArchiveStreamUrl,
  getArchiveDownloadUrl,
  isArchiveDownloadUrl,
  isFmp4FileName,
} from './archiveStream.js';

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


test('download action uses top-level Archive attachment navigation, not a hidden iframe', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /const downloadUrl = getArchiveDownloadUrl\(selectedVideoLink\)/);
  assert.match(app, /<a className="download-button" href=\{downloadUrl\} aria-label=/);
  assert.doesNotMatch(app, /reelbox-download-target/);
  assert.doesNotMatch(app, /target=\{downloadTarget\}/);
  assert.doesNotMatch(app, /className="download-button"[^>]*\sdownload(?:\s|>|=)/);
});

test('download URL upgrades existing Archive.org download flags without changing the original file path', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0&source=reelbox';
  const result = new URL(getArchiveDownloadUrl(source));
  assert.equal(result.pathname, '/download/example-film/feature.ia.mp4');
  assert.equal(result.searchParams.get('download'), '1');
  assert.equal(result.searchParams.get('source'), 'reelbox');
});
