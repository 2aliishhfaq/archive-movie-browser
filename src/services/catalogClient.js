import { normalizeMovieCategories } from './movieCategories.js';

const CATALOG_EDGE_URL = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
const MOVIE_CHANGE_KEY = 'reelbox-movies-updated';

function announceMovieChange() {
  try {
    const channel = new BroadcastChannel('reelbox-movies');
    channel.postMessage({ type: 'changed' });
    channel.close();
  } catch { /* BroadcastChannel is optional; storage events cover other tabs. */ }
  try { localStorage.setItem(MOVIE_CHANGE_KEY, String(Date.now())); }
  catch { /* The server-side cache version remains authoritative. */ }
}


async function fetchCatalogRevision(signal) {
  try {
    const response = await fetch(CATALOG_EDGE_URL + '/catalog/version', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    const version = String(data?.version ?? '');
    return data?.cacheable === true && /^[0-9]{1,24}$/.test(version) ? version : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

async function fetchCategoryOptions(signal) {
  // The Worker checks the authoritative mutation version, then serves the matching
  // long-lived edge entry. This avoids a Vercel/Redis round trip on routine page loads.
  try {
    const response = await fetch(CATALOG_EDGE_URL + '/catalog?categories=1', {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (response.ok) {
      const data = await response.json();
      return normalizeMovieCategories(data.categories);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  // Direct API is a resilience fallback only; its own Redis cache remains versioned.
  try {
    const response = await fetch('/api/movies?categories=1', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    });
    if (response.ok) {
      const data = await response.json();
      return normalizeMovieCategories(data.categories);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  return [];
}

export { CATALOG_EDGE_URL, MOVIE_CHANGE_KEY, announceMovieChange, fetchCatalogRevision, fetchCategoryOptions };
