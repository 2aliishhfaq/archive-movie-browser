import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDownloadFilename, sanitizeDownloadFilename, createDownloadContentDisposition } from '../../shared/downloadFilename.js';

test('builds a user-facing movie filename', () => {
  assert.equal(buildDownloadFilename({ title: 'The Odyssey 2026' }), 'The Odyssey 2026.mp4');
});

test('includes show, season and episode for a series episode', () => {
  assert.equal(buildDownloadFilename({ title: 'The Last Kingdom', seasonNumber: 2, episodeNumber: 7 }), 'The Last Kingdom - S02E07.mp4');
});

test('includes season when episode metadata is missing', () => {
  assert.equal(buildDownloadFilename({ title: 'The Last Kingdom', season: 'Season 3' }), 'The Last Kingdom - Season 03.mp4');
});

test('strips unsafe characters, normalizes whitespace and enforces MP4', () => {
  assert.equal(sanitizeDownloadFilename('  A/B:C*D?E"F<G>H|  Movie   Name.webm  '), 'ABCDEFGH Movie Name.mp4');
  assert.equal(sanitizeDownloadFilename('   '), 'ReelBox Movie.mp4');
  assert.ok(sanitizeDownloadFilename('x'.repeat(300)).length <= 164);
});

test('creates an RFC 5987 UTF-8 attachment disposition', () => {
  const header = createDownloadContentDisposition('The Odyssey 2026.mp4');
  assert.equal(header, 'attachment; filename="The Odyssey 2026.mp4"; filename*=UTF-8\'\'The%20Odyssey%202026.mp4');
});
