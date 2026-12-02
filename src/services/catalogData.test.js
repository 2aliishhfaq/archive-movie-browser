import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCatalogData, getOptimizedPosterUrl } from './catalogData.js';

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


test('reduces oversized Pinterest poster variants to 474px', () => {
  assert.equal(
    getOptimizedPosterUrl('https://i.pinimg.com/1200x/ef/35/40/poster.jpg'),
    'https://i.pinimg.com/474x/ef/35/40/poster.jpg'
  );
  assert.equal(
    getOptimizedPosterUrl('https://i.pinimg.com/736x/ef/35/40/poster.jpg'),
    'https://i.pinimg.com/474x/ef/35/40/poster.jpg'
  );
});

test('uses bounded Cloudinary transformations for poster thumbnails', () => {
  assert.equal(
    getOptimizedPosterUrl('https://res.cloudinary.com/demo/image/upload/v123/poster.jpg'),
    'https://res.cloudinary.com/demo/image/upload/c_fill,w_480,h_720,q_auto,f_auto/v123/poster.jpg'
  );
});

test('rejects non-HTTPS and invalid poster URLs', () => {
  assert.equal(getOptimizedPosterUrl('http://example.com/poster.jpg'), null);
  assert.equal(getOptimizedPosterUrl('not a URL'), null);
});


test('uses compact 236px variants for low-bandwidth mobile catalogues', () => {
  assert.equal(
    getOptimizedPosterUrl('https://i.pinimg.com/1200x/ef/35/40/poster.jpg', { compact: true }),
    'https://i.pinimg.com/236x/ef/35/40/poster.jpg'
  );
  assert.equal(
    getOptimizedPosterUrl('https://res.cloudinary.com/demo/image/upload/v123/poster.jpg', { compact: true }),
    'https://res.cloudinary.com/demo/image/upload/c_fill,w_240,h_360,q_auto,f_auto/v123/poster.jpg'
  );
});
