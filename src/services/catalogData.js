/** Only numeric database IDs can identify records explicitly published in the Admin dashboard. */
export function isPublishedCatalogMovieId(value) {
  return /^\\d{1,18}$/.test(String(value ?? ''));
}

/** Normalize database catalogue JSON before it reaches React rendering. */
export function normalizeCatalogData(payload, { forceDirectArchive = false } = {}) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const rows = Array.isArray(source.movies) ? source.movies : [];
  const movies = rows.flatMap(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];

    const movieName = typeof row.movie_name === 'string' ? row.movie_name.trim().slice(0, 240) : '';
    const movieLink = typeof row.movie_link === 'string' ? row.movie_link.trim() : '';
    const id = String(row.id ?? '');
    if (!movieName || !movieLink || !isPublishedCatalogMovieId(id)) return [];

    return [{
      ...row,
      id,
      movie_name: movieName,
      category: typeof row.category === 'string' ? row.category.trim().slice(0, 100) : '',
      poster: typeof row.poster === 'string' ? row.poster : null,
      movie_link: movieLink,
      direct_archive: forceDirectArchive || row.direct_archive === true,
    }];
  });

  const rawTotal = Number(source.total);
  const rejectedRows = rows.length - movies.length;
  const total = rejectedRows > 0
    ? movies.length
    : Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.max(movies.length, Math.floor(rawTotal))
      : movies.length;

  return { ...source, movies, total };
}


/** Serve poster-sized variants instead of downloading 700–1200px originals into small cards. */
export function getOptimizedPosterUrl(value, { compact = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;

    const width = compact ? 236 : 474;
    if (url.hostname.toLowerCase() === 'i.pinimg.com') {
      url.pathname = url.pathname.replace(/^\/(?:1200x|736x|600x|474x|236x)\//i, `/${width}x/`);
    } else if (url.hostname.toLowerCase() === 'res.cloudinary.com' && /\/image\/upload\//i.test(url.pathname)) {
      const dimensions = compact ? 'w_240,h_360' : 'w_480,h_720';
      url.pathname = url.pathname.replace(/\/image\/upload\//i, `/image/upload/c_fill,${dimensions},q_auto,f_auto/`);
    }
    return url.toString();
  } catch {
    return null;
  }
}
