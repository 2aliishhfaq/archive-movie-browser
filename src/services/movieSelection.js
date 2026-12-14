import { normalizeCatalogData } from './catalogData.js';
import { normalizeMovieLinks } from './movieLinks.js';

/** Never let malformed legacy episode metadata escape into a React render. */
export function getSafeMovieLinks(movie) {
  if (!movie || typeof movie !== 'object' || Array.isArray(movie)) return [];
  try {
    const links = normalizeMovieLinks(movie.movie_links, movie.movie_link);
    if (links.length) return links;
  } catch {
    // Older cached rows may contain invalid optional movie_links JSON.
  }
  try {
    return normalizeMovieLinks(movie.movie_link);
  } catch {
    return [];
  }
}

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

  return { ...movie, movie_links: getSafeMovieLinks(candidate) };
}
