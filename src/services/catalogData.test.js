import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCatalogData, getOptimizedPosterUrl, isPublishedCatalogMovieId } from './catalogData.js';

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

test('filters malformed and non-Admin catalogue rows before React renders them', () => {
  const data = normalizeCatalogData({ movies: [
    null,
    'not a movie',
    [],
    { id: 'archive-unapproved', movie_name: 'Public Archive result', movie_link: 'https://archive.org/details/public' },
    { movie_name: 'Missing database ID', movie_link: 'https://archive.org/download/id/missing.mp4' },
    { id: 18, movie_name: { text: 'bad React child' }, movie_link: 'https://archive.org/download/id/a.mp4' },
    { id: '19', movie_name: 'Missing link' },
    { id: '20', movie_name: 'Admin-published title', movie_link: 'https://archive.org/download/id/b.mp4', category: {}, poster: 9 },
  ] });
  assert.equal(data.movies.length, 1);
  assert.equal(data.movies[0].id, '20');
  assert.equal(data.movies[0].movie_name, 'Admin-published title');
  assert.equal(data.movies[0].category, '');
  assert.equal(data.movies[0].poster, null);
  assert.equal(data.total, 1);
});

test('recognizes only numeric database movie IDs as published catalogue records', () => {
  for (const id of [1, '1', '00042', '999999999999999999']) assert.equal(isPublishedCatalogMovieId(id), true);
  for (const id of [null, undefined, '', 'archive-abc', 'catalog-1', '1.2', '-1', '1e3', '1234567890123456789']) {
    assert.equal(isPublishedCatalogMovieId(id), false, String(id));
  }
});

test('non-array catalogue payloads safely become an empty catalogue', () => {
  assert.deepEqual(normalizeCatalogData({ movies: { first: {} }, total: 'bad' }), {
    movies: [], total: 0,
  });
  assert.deepEqual(normalizeCatalogData(null), { movies: [], total: 0 });
});

test('Vercel fallback rows can be marked as direct Archive sources', () => {
  const data = normalizeCatalogData({ movies: [{ id: 99, movie_name: 'Film', movie_link: 'https://archive.org/details/id' }] }, { forceDirectArchive: true });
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
