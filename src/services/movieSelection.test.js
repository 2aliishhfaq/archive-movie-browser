import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSelectedMovie, getSafeMovieLinks } from './movieSelection.js';

test('normalizes a valid Archive.org movie before opening the player', () => {
  const movie = normalizeSelectedMovie({
    id: 42,
    movie_name: '  Example Film  ',
    category: 'Drama',
    movie_link: 'https://archive.org/download/example/film.mp4',
  });

  assert.equal(movie.id, '42');
  assert.equal(movie.movie_name, 'Example Film');
  assert.equal(movie.movie_link, 'https://archive.org/download/example/film.mp4');
});

test('keeps validated multiple episode links when selecting a movie', () => {
  const movie = normalizeSelectedMovie({
    id: 43,
    movie_name: 'Series',
    movie_link: 'https://archive.org/download/show/episode-1.mp4',
    movie_links: [
      { title: 'Episode 1', url: 'https://archive.org/download/show/episode-1.mp4' },
      { title: 'Episode 2', url: 'https://archive.org/download/show/episode-2.mp4' },
    ],
  });
  assert.equal(movie.movie_links.length, 2);
  assert.equal(movie.movie_links[1].title, 'Episode 2');
});

test('falls back to the legacy movie_link when an optional episode array is malformed', () => {
  const movie = normalizeSelectedMovie({
    id: 44,
    movie_name: 'Legacy',
    movie_link: 'https://archive.org/download/show/movie.mp4',
    movie_links: [{ title: 'Bad', url: 'https://example.com/blocked.mp4' }],
  });
  assert.equal(movie.movie_links.length, 1);
  assert.equal(movie.movie_links[0].url, movie.movie_link);
});

test('rejects empty, malformed and non-Archive movie records safely', () => {
  for (const value of [
    null,
    undefined,
    [],
    {},
    { movie_name: 'Missing link' },
    { movie_name: 'Bad link', movie_link: 'not-a-url' },
    { movie_name: 'Insecure', movie_link: 'http://archive.org/download/a/a.mp4' },
    { movie_name: 'Untrusted host', movie_link: 'https://archive.org.example.com/download/a/a.mp4' },
    { movie_name: 'Credentials', movie_link: 'https://user:pass@archive.org/download/a/a.mp4' },
  ]) {
    assert.equal(normalizeSelectedMovie(value), null);
  }
});


test('safe player-link lookup falls back to the primary movie URL for stale episode metadata', () => {
  const fallback = 'https://archive.org/download/show/episode-1.mp4';
  const tooManyLinks = Array.from({ length: 41 }, (_, index) => ({
    title: 'Episode ' + (index + 1),
    url: 'https://archive.org/download/show/episode-' + (index + 1) + '.mp4',
  }));

  for (const movieLinks of [
    '[broken json',
    { not: 'an array' },
    tooManyLinks,
    [{ title: 'Bad', url: 'https://example.com/video.mp4' }],
  ]) {
    assert.deepEqual(getSafeMovieLinks({ movie_link: fallback, movie_links: movieLinks }), [
      { title: 'Episode 1', url: fallback },
    ]);
  }
});

test('safe player-link lookup never throws for missing or wholly invalid movie data', () => {
  assert.deepEqual(getSafeMovieLinks(null), []);
  assert.deepEqual(getSafeMovieLinks({ movie_link: 'not-a-url', movie_links: '[broken' }), []);
});
