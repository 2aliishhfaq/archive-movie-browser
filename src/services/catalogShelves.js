import { normalizeCatalogData } from './catalogData.js';
import { normalizeMovieCategories } from './movieCategories.js';


export function groupCatalogRowsIntoShelves(rows, shelfLimit = 8) {
  if (!Array.isArray(rows)) return [];
  const limit = Math.min(8, Math.max(1, Number.parseInt(shelfLimit, 10) || 8));
  const shelvesByCategory = new Map();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const category = typeof row.category === 'string' ? row.category.trim().replace(/\\s+/g, ' ') : '';
    const movieName = typeof row.movie_name === 'string' ? row.movie_name.trim() : '';
    const movieLink = typeof row.movie_link === 'string' ? row.movie_link.trim() : '';
    if (!category || !movieName || !movieLink) continue;

    const key = category.toLocaleLowerCase('en');
    let shelf = shelvesByCategory.get(key);
    if (!shelf) {
      shelf = { category, total: Number(row.category_total || 0), movies: [] };
      shelvesByCategory.set(key, shelf);
    }
    shelf.total = Math.max(shelf.total, Number(row.category_total || 0));
    if (shelf.movies.length >= limit) continue;
    const id = row.id === null || row.id === undefined ? null : String(row.id);
    if (id && shelf.movies.some(movie => movie.id === id)) continue;
    shelf.movies.push({
      id: id || ('catalog-' + shelf.movies.length + '-' + movieLink),
      movie_name: movieName,
      category: shelf.category,
      poster: typeof row.poster === 'string' ? row.poster : null,
      movie_link: movieLink,
      ...(Array.isArray(row.movie_links) ? { movie_links: row.movie_links } : {}),
    });
  }

  return [...shelvesByCategory.values()].sort((a, b) =>
    a.category.localeCompare(b.category, undefined, { sensitivity: 'base', numeric: true })
  );
}

/** Validate and normalize one grouped home response without issuing per-category requests. */
export function normalizeHomeCatalog(payload) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const shelfMap = new Map();

  if (Array.isArray(source.shelves)) {
    for (const rawShelf of source.shelves) {
      if (!rawShelf || typeof rawShelf !== 'object' || Array.isArray(rawShelf)) continue;
      const category = typeof rawShelf.category === 'string' ? rawShelf.category.trim().replace(/\s+/g, ' ') : '';
      if (!category) continue;
      const normalized = normalizeCatalogData({
        movies: rawShelf.movies,
        total: rawShelf.total,
      });
      if (!normalized.movies.length) continue;

      const key = category.toLocaleLowerCase('en');
      const previous = shelfMap.get(key);
      if (previous) {
        const known = new Set(previous.movies.map(movie => movie.id));
        previous.movies.push(...normalized.movies.filter(movie => !known.has(movie.id)).slice(0, Math.max(0, 8 - previous.movies.length)));
        previous.total = Math.max(previous.total, normalized.total);
      } else {
        shelfMap.set(key, {
          category,
          total: normalized.total,
          movies: normalized.movies.slice(0, 8).map(movie => ({ ...movie, category })),
        });
      }
    }
  } else if (Array.isArray(source.movies)) {
    // Compatibility fallback for the old flat catalogue and Archive.org outage response.
    const normalized = normalizeCatalogData(source);
    for (const movie of normalized.movies) {
      const category = movie.category || 'Archive.org';
      const key = category.toLocaleLowerCase('en');
      let shelf = shelfMap.get(key);
      if (!shelf) {
        shelf = { category, total: 0, movies: [] };
        shelfMap.set(key, shelf);
      }
      shelf.total += 1;
      if (shelf.movies.length < 8) shelf.movies.push({ ...movie, category });
    }
  }

  const shelves = [...shelfMap.values()].sort((a, b) =>
    a.category.localeCompare(b.category, undefined, { sensitivity: 'base', numeric: true })
  );
  const categories = normalizeMovieCategories([
    ...(Array.isArray(source.categories) ? source.categories : []),
    ...shelves.map(shelf => shelf.category),
  ]);

  return {
    categories,
    shelves,
    total: Number.isFinite(Number(source.total))
      ? Math.max(0, Math.floor(Number(source.total)))
      : shelves.reduce((sum, shelf) => sum + shelf.total, 0),
    shelfLimit: 8,
  };
}
