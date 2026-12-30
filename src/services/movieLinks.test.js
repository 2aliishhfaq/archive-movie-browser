import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMovieLinksForEditor, normalizeMovieLinks, parseMovieLinksInput } from './movieLinks.js';

const first = 'https://archive.org/download/show/episode-1.mp4';
const second = 'https://archive.org/download/show/episode-2.mp4';

test('keeps a legacy single movie_link as one playable link', () => {
  assert.deepEqual(normalizeMovieLinks(undefined, first), [{ title: 'Episode 1', url: first }]);
  assert.deepEqual(parseMovieLinksInput(first), [{ title: 'Episode 1', url: first }]);
  assert.equal(formatMovieLinksForEditor([], first), first);
});

test('parses a JSON array of titled episode links', () => {
  const links = parseMovieLinksInput(JSON.stringify([{ title: 'Episode 1', url: first }, { title: 'Episode 2', url: second }]));
  assert.deepEqual(links, [{ title: 'Episode 1', url: first }, { title: 'Episode 2', url: second }]);
  assert.equal(formatMovieLinksForEditor(links, first), JSON.stringify(links, null, 2));
});

test('accepts string arrays and creates episode labels automatically', () => {
  assert.deepEqual(normalizeMovieLinks([first, second]), [{ title: 'Episode 1', url: first }, { title: 'Episode 2', url: second }]);
});

test('deduplicates repeated episode URLs without reordering the first occurrence', () => {
  assert.deepEqual(normalizeMovieLinks([first, { title: 'Duplicate', url: first }, second]), [{ title: 'Episode 1', url: first }, { title: 'Episode 2', url: second }]);
});

test('accepts secure R2 object links for movies and episode lists', () => {
  const r2 = 'https://bucket.r2.dev/path/movie.mkv';
  assert.deepEqual(parseMovieLinksInput(r2), [{ title: 'Episode 1', url: r2 }]);
  assert.deepEqual(normalizeMovieLinks([{ title: 'R2 version', url: r2 }]), [{ title: 'R2 version', url: r2 }]);
  assert.throws(() => normalizeMovieLinks(['https://r2.dev/path/movie.mkv']), /valid HTTPS Archive.org or Cloudflare R2 URL/);
  assert.throws(() => normalizeMovieLinks(['https://bucket.r2.dev.evil.test/movie.mkv']), /valid HTTPS Archive.org or Cloudflare R2 URL/);
});

test('rejects malformed JSON, empty lists, invalid hosts and insecure URLs', () => {
  assert.throws(() => parseMovieLinksInput('[broken'), /JSON is invalid/);
  assert.throws(() => parseMovieLinksInput('[]'), /at least one/);
  assert.throws(() => normalizeMovieLinks([{ title: 'Bad', url: 'https://archive.org.evil.test/a.mp4' }]), /valid HTTPS Internet Archive URL/);
  assert.throws(() => normalizeMovieLinks(['http://archive.org/download/a/a.mp4']), /valid HTTPS Internet Archive URL/);
  assert.throws(() => normalizeMovieLinks(['https://user:pass@archive.org/download/a/a.mp4']), /valid HTTPS Internet Archive URL/);
});

test('caps the number of episode links and keeps the legacy fallback', () => {
  const tooMany = Array.from({ length: 41 }, (_, index) => 'https://archive.org/download/show/episode-' + index + '.mp4');
  assert.throws(() => normalizeMovieLinks(tooMany), /at most 40/);
  assert.deepEqual(normalizeMovieLinks([], first), [{ title: 'Episode 1', url: first }]);
});
