import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCatalogData } from './catalogData.js';

test('normalizes a valid catalogue without changing supported fields', () => {
  const data = normalizeCatalogData({ total: 40, movies: [{
    id: 12, movie_name: ' Film ', category: 'Action', poster: 'https://example.com/poster.jpg',
    movie_link: 'https://archive.org/download/id/film.mp4', direct_archive: true,
  }] });
  assert.equal(data.total, 40);
  assert.deepEqual(data.movies[0], {
    id: '12', movie_name: 'Film', category: 'Action', poster: 'https://example.com/poster.jpg',
    movie_link: 'https://archive.org/download/id/film.mp4', direct_archive: true,
  });
});

test('filters malformed rows before React maps over the catalogue', () => {
  const data = normalizeCatalogData({ movies: [
    null,
    'not a movie',
    [],
    { movie_name: { text: 'bad React child' }, movie_link: 'https://archive.org/download/id/a.mp4' },
    { movie_name: 'Missing link' },
    { movie_name: 'Valid title', movie_link: 'https://archive.org/download/id/b.mp4', category: {}, poster: 9 },
  ] });
  assert.equal(data.movies.length, 1);
  assert.equal(data.movies[0].movie_name, 'Valid title');
  assert.equal(data.movies[0].category, '');
  assert.equal(data.movies[0].poster, null);
  assert.match(data.movies[0].id, /^catalog-/);
  assert.equal(data.total, 1);
});

test('non-array catalogue payloads safely become an empty catalogue', () => {
  assert.deepEqual(normalizeCatalogData({ movies: { first: {} }, total: 'bad' }), {
    movies: [], total: 0,
  });
  assert.deepEqual(normalizeCatalogData(null), { movies: [], total: 0 });
});

test('Vercel fallback rows can be marked as direct Archive sources', () => {
  const data = normalizeCatalogData({ movies: [{ movie_name: 'Film', movie_link: 'https://archive.org/details/id' }] }, { forceDirectArchive: true });
  assert.equal(data.movies[0].direct_archive, true);
});
