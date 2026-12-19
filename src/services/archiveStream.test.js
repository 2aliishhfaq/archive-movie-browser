import test from 'node:test';
import assert from 'node:assert/strict';
import { FMP4_RANGE_CHUNK_BYTES, getArchiveStreamUrl, isFmp4FileName } from './archiveStream.js';

test('retains the historical range chunk constant for Worker compatibility', () => {
  assert.equal(FMP4_RANGE_CHUNK_BYTES, 8 * 1024 * 1024);
});

test('keeps Archive.org MP4 playback on the origin CDN to avoid Worker requests per media range', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0';
  assert.equal(getArchiveStreamUrl(source), source);
});

test('allows Archive.org storage subdomains and preserves encoded filenames', () => {
  const source = 'https://ia800504.us.archive.org/12/items/example/a%20movie.mp4';
  assert.equal(getArchiveStreamUrl(source), source);
});

test('does not rewrite non-Archive, insecure, non-download, or non-MP4 URLs', () => {
  for (const source of [
    'https://example.com/video.mp4',
    'http://archive.org/download/id/video.mp4',
    'https://notarchive.org/download/id/video.mp4',
    'https://archive.org/details/id',
    'https://archive.org/download/id/video.webm',
  ]) {
    assert.equal(getArchiveStreamUrl(source), source);
  }
});

test('only accepts MP4-family Archive files for the fMP4 player', () => {
  assert.equal(isFmp4FileName('video.mp4'), true);
  assert.equal(isFmp4FileName('video.ia.mp4'), true);
  assert.equal(isFmp4FileName('folder/video.m4v'), true);
  assert.equal(isFmp4FileName('video.webm'), false);
  assert.equal(isFmp4FileName('video.ogv'), false);
  assert.equal(isFmp4FileName('video.m3u8'), false);
});
