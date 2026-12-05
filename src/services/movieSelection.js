import { normalizeCatalogData } from './catalogData.js';

/**
 * Validate one clicked/pending movie before it enters player state.
 * Catalogue data can outlive API/schema changes in a browser's local snapshot.
 */
export function normalizeSelectedMovie(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const movie = normalizeCatalogData({ movies: [candidate] }).movies[0];
  if (!movie) return null;

  try {
    const url = new URL(movie.movie_link);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== 'https:' ||
      (host !== 'archive.org' && !host.endsWith('.archive.org')) ||
      url.username ||
      url.password
    ) return null;
  } catch {
    return null;
  }

  return movie;
}
