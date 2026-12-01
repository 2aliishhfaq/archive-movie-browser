/** Normalize external/cached catalogue JSON before it reaches React rendering. */
export function normalizeCatalogData(payload, { forceDirectArchive = false } = {}) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const rows = Array.isArray(source.movies) ? source.movies : [];
  const movies = rows.flatMap((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];

    const movieName = typeof row.movie_name === 'string' ? row.movie_name.trim().slice(0, 240) : '';
    const movieLink = typeof row.movie_link === 'string' ? row.movie_link.trim() : '';
    if (!movieName || !movieLink) return [];

    const rawId = row.id;
    const id = typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId))
      ? String(rawId)
      : `catalog-${index}-${movieLink}`;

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
  const total = Number.isFinite(rawTotal) && rawTotal >= 0
    ? Math.max(movies.length, Math.floor(rawTotal))
    : movies.length;

  return { ...source, movies, total };
}
