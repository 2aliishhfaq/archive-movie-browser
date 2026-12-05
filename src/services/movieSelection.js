import { normalizeCatalogData } from './catalogData.js';
import { normalizeMovieLinks } from './movieLinks.js';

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

  let movieLinks;
  try {
    movieLinks = normalizeMovieLinks(candidate.movie_links, movie.movie_link);
  } catch {
    // A malformed optional episode array must not block the older single movie_link.
    movieLinks = normalizeMovieLinks(movie.movie_link);
  }
  return { ...movie, movie_links: movieLinks };
}
