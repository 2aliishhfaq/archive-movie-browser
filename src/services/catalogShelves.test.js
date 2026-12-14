import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHomeCatalog, groupCatalogRowsIntoShelves } from './catalogShelves.js';

const movie = (id, name, category) => ({
  id,
  movie_name: name,
  category,
  poster: 'https://example.com/' + id + '.jpg',
  movie_link: 'https://archive.org/download/' + id + '/' + id + '.mp4',
});

test('normalizes multiple category shelves and keeps their counts', () => {
  const data = normalizeHomeCatalog({
    total: 30,
    categories: ['Action', 'Comedy'],
    shelves: [
      { category: 'Comedy', total: 12, movies: [movie(3, 'Film C', 'Comedy')] },
      { category: 'Action', total: 18, movies: [movie(1, 'Film A', 'Action'), movie(2, 'Film B', 'Action')] },
    ],
  });

  assert.deepEqual(data.categories, ['Action', 'Comedy']);
  assert.deepEqual(data.shelves.map(shelf => shelf.category), ['Action', 'Comedy']);
  assert.deepEqual(data.shelves.map(shelf => shelf.total), [18, 12]);
  assert.deepEqual(data.shelves.map(shelf => shelf.movies.length), [2, 1]);
  assert.equal(data.total, 30);
});

test('limits every shelf to eight movies and ignores malformed shelf data', () => {
  const data = normalizeHomeCatalog({
    shelves: [
      { category: 'Action', total: 12, movies: Array.from({ length: 12 }, (_, i) => movie(i + 1, 'Film ' + i, 'Action')) },
      null,
      { category: '', movies: [movie(30, 'Invalid category', '')] },
      { category: 'Empty', movies: [{ movie_name: 'No source' }] },
    ],
  });

  assert.equal(data.shelves.length, 1);
  assert.equal(data.shelves[0].movies.length, 8);
  assert.equal(data.shelves[0].total, 12);
});

test('merges case and whitespace variants without duplicating shelves', () => {
  const data = normalizeHomeCatalog({
    shelves: [
      { category: ' action ', total: 2, movies: [movie(1, 'One', 'action')] },
      { category: 'Action', total: 3, movies: [movie(2, 'Two', 'Action')] },
    ],
  });

  assert.equal(data.shelves.length, 1);
  assert.equal(data.shelves[0].total, 3);
  assert.equal(data.shelves[0].movies.length, 2);
  assert.deepEqual(data.categories, ['action']);
});

test('converts the old flat catalogue into reusable category shelves', () => {
  const data = normalizeHomeCatalog({
    total: 2,
    movies: [movie(1, 'One', 'Drama'), movie(2, 'Two', 'Drama')],
  });

  assert.deepEqual(data.categories, ['Drama']);
  assert.equal(data.shelves.length, 1);
  assert.equal(data.shelves[0].movies.length, 2);
});

test('returns an empty but valid home model for unavailable payloads', () => {
  assert.deepEqual(normalizeHomeCatalog(null), {
    categories: [],
    shelves: [],
    total: 0,
    shelfLimit: 8,
  });
});


test('groups SQL rows into capped shelves with category totals', () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      movie_name: 'Action ' + i,
      category: 'Action',
      poster: null,
      movie_link: 'https://archive.org/download/action-' + i + '/movie.mp4',
      category_total: 17,
    })),
    ...Array.from({ length: 3 }, (_, i) => ({
      id: 50 + i,
      movie_name: 'Comedy ' + i,
      category: 'Comedy',
      poster: null,
      movie_link: 'https://archive.org/download/comedy-' + i + '/movie.mp4',
      category_total: 3,
    })),
  ];
  const shelves = groupCatalogRowsIntoShelves(rows, 8);
  assert.deepEqual(shelves.map(shelf => shelf.category), ['Action', 'Comedy']);
  assert.deepEqual(shelves.map(shelf => shelf.total), [17, 3]);
  assert.deepEqual(shelves.map(shelf => shelf.movies.length), [8, 3]);
  assert.equal(shelves[0].movies.every(movie => movie.category === 'Action'), true);
});

test('ignores malformed and non-Admin SQL rows and safely applies the maximum shelf size', () => {
  const rows = [
    null,
    { category: 'Action', movie_name: 'No link', id: 1 },
    { id: 'archive-public', movie_name: 'Public Archive result', category: 'Action', movie_link: 'https://archive.org/details/public' },
    { id: null, movie_name: 'No database ID', category: 'Action', movie_link: 'https://archive.org/details/no-id' },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      movie_name: 'Film ' + i,
      category: 'Action',
      movie_link: 'https://archive.org/download/a' + i + '/a.mp4',
      category_total: 10,
    })),
  ];
  const shelves = groupCatalogRowsIntoShelves(rows, 99);
  assert.equal(shelves.length, 1);
  assert.equal(shelves[0].movies.length, 8);
  assert.equal(shelves[0].movies.every(movie => /^\\d+$/.test(movie.id)), true);
});


test('keeps JSONB episode links on grouped movie cards for the player', () => {
  const links = [
    { title: 'Episode 1', url: 'https://archive.org/download/show/ep1.mp4' },
    { title: 'Episode 2', url: 'https://archive.org/download/show/ep2.mp4' },
  ];
  const result = groupCatalogRowsIntoShelves([{
    id: 91,
    movie_name: 'Series',
    category: 'Series',
    movie_link: links[0].url,
    movie_links: links,
  }]);
  assert.deepEqual(result[0].movies[0].movie_links, links);
});


test('drops previously cached public Archive cards from flat home snapshots', () => {
  const data = normalizeHomeCatalog({
    total: 2,
    movies: [
      { id: 'archive-public', movie_name: 'Public Archive result', category: 'Archive.org', movie_link: 'https://archive.org/details/public' },
      movie(77, 'Admin-published film', 'Action'),
    ],
  });
  assert.equal(data.shelves.length, 1);
  assert.equal(data.shelves[0].category, 'Action');
  assert.deepEqual(data.shelves[0].movies.map(item => item.id), ['77']);
});
