import React, { useEffect, useState } from 'react';
import { announceMovieChange, fetchCategoryOptions } from './services/catalogClient.js';
import { formatMovieLinksForEditor, parseMovieLinksInput } from './services/movieLinks.js';

function AdminPanel() {
  const [token, setToken] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('Feature Films');
  const [limit, setLimit] = useState(5);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [manualMovie, setManualMovie] = useState({ movie_name: '', category: '', poster: '', movie_link: '' });
  const [manualBusy, setManualBusy] = useState(false);
  const [manualMessage, setManualMessage] = useState('');
  const [adminMovies, setAdminMovies] = useState([]);
  const [editingId, setEditingId] = useState(null);
  const [adminLoading, setAdminLoading] = useState(false);
  const [availableCategories, setAvailableCategories] = useState([]);
  const [pendingCacheScopes, setPendingCacheScopes] = useState([]);
  const [cacheRetryBusy, setCacheRetryBusy] = useState(false);
  const [maintenance, setMaintenance] = useState({ enabled: false, message: 'We are performing scheduled maintenance. Please check back soon.' });
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [maintenanceError, setMaintenanceError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetchCategoryOptions(controller.signal).then(setAvailableCategories).catch(() => {});
    return () => controller.abort();
  }, []);

  async function loadMaintenance() {
    try {
      const response = await fetch('/api/movies?maintenance=1&_=' + Date.now(), { cache: 'no-store', credentials: 'same-origin', headers: { 'Cache-Control': 'no-cache' } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not read maintenance status.');
      setMaintenance({ enabled: data.enabled === true, message: data.message || 'We are performing scheduled maintenance. Please check back soon.' });
    } catch (err) { setMaintenanceError(err.message || 'Could not read maintenance status.'); }
  }

  async function setMaintenanceMode(enabled) {
    if (maintenanceBusy) return;
    const confirmation = enabled
      ? 'Turn ON Maintenance Mode? Public visitors will no longer be able to browse the catalogue.'
      : 'Turn OFF Maintenance Mode and make the public catalogue available again?';
    if (!window.confirm(confirmation)) return;
    setMaintenanceBusy(true);
    setMaintenanceError('');
    try {
      const response = await fetch('/api/movies', {
        method: 'POST',
        credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'maintenance', enabled, message: maintenance.message }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not update maintenance mode.');
      setMaintenance({ enabled: data.enabled === true, message: data.message });
    } catch (err) { setMaintenanceError(err.message || 'Maintenance setting failed.'); }
    finally { setMaintenanceBusy(false); }
  }

  async function loadAdminMovies() {
    setAdminLoading(true);
    try {
      const response = await fetch('/api/movies?admin=1&limit=500&offset=0', { credentials: 'same-origin' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load movie library.');
      setAdminMovies(data.movies || []);
    } catch (err) { setError(err.message || 'Could not load movie library.'); }
    finally { setAdminLoading(false); }
  }

  useEffect(() => {
    // Remove the old JavaScript-readable admin secret left by previous app versions.
    try { window.sessionStorage.removeItem('archive-admin-token'); } catch { /* Storage may be unavailable. */ }
    let active = true;
    fetch('/api/movies?adminSession=1', { credentials: 'same-origin', cache: 'no-store' })
      .then(response => response.json())
      .then(data => {
        if (!active || data.authenticated !== true) return;
        setAuthorized(true);
        loadAdminMovies();
        loadMaintenance();
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  async function unlockDashboard(event) {
    event.preventDefault();
    setError('');
    setAuthBusy(true);
    try {
      const response = await fetch('/api/movies', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'admin-session-login', password: token.trim() }),
      });
      const data = await response.json();
      if (!response.ok || data.authenticated !== true) throw new Error(data.error || 'Incorrect password. Access denied.');
      setToken('');
      setAuthorized(true);
      await Promise.all([loadAdminMovies(), loadMaintenance()]);
    } catch (err) { setError(err.message || 'Could not verify password.'); }
    finally { setAuthBusy(false); }
  }

  async function deleteMovie(id) {
    if (!window.confirm('Delete this movie from the public catalogue?')) return;
    try {
      const response = await fetch('/api/movies', { method: 'DELETE', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Delete failed.');
      announceMovieChange();
      setAdminMovies(rows => rows.filter(movie => String(movie.id) !== String(id)));
      setPendingCacheScopes(data.cacheInvalidated === false ? data.cacheScopes || [] : []);
      setManualMessage(data.cacheInvalidated === false
        ? 'Movie deleted, but cache refresh is pending. The previous public catalogue remains available until refresh succeeds.'
        : 'Movie deleted from the catalogue.');
      fetchCategoryOptions().then(setAvailableCategories).catch(() => {});
    } catch (err) { setError(err.message || 'Delete failed.'); }
  }

  function editMovie(movie) {
    setEditingId(movie.id);
    setManualMovie({ movie_name: movie.movie_name || '', category: movie.category || '', poster: movie.poster || '', movie_link: formatMovieLinksForEditor(movie.movie_links, movie.movie_link) });
    document.getElementById('movie-editor')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function publishMovie(event) {
    event.preventDefault();
    setManualMessage('');
    setManualBusy(true);
    try {
      const movieLinks = parseMovieLinksInput(manualMovie.movie_link);
      const moviePayload = {
        ...manualMovie,
        // Keep movie_link populated for older app versions and integrations.
        movie_link: movieLinks[0].url,
        movie_links: movieLinks,
      };
      const response = await fetch('/api/movies', {
        method: editingId ? 'PUT' : 'POST',
        credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editingId ? { ...moviePayload, id: editingId } : moviePayload),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save movie.');
      if (data.unchanged) {
        setManualMessage('No changes detected. The existing catalogue cache was kept.');
        setManualMovie({ movie_name: '', category: '', poster: '', movie_link: '' });
        setEditingId(null);
        return;
      }
      announceMovieChange();
      setPendingCacheScopes(data.cacheInvalidated === false ? data.cacheScopes || [] : []);
      setManualMessage(data.cacheInvalidated === false
        ? 'Movie saved, but cache refresh is pending. The previous public catalogue remains available until refresh succeeds.'
        : editingId ? 'Movie updated successfully.' : 'Movie published to the public catalogue.');
      setManualMovie({ movie_name: '', category: '', poster: '', movie_link: '' });
      setEditingId(null);
      await Promise.all([
        loadAdminMovies(),
        fetchCategoryOptions().then(setAvailableCategories),
      ]);
    } catch (err) { setManualMessage(err.message || 'Save failed.'); }
    finally { setManualBusy(false); }
  }

  async function retryCacheRefresh() {
    if (!pendingCacheScopes.length || cacheRetryBusy) return;
    setCacheRetryBusy(true);
    try {
      const response = await fetch('/api/movies', {
        method: 'POST',
        credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh-cache', cacheScopes: pendingCacheScopes }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Cache refresh retry failed.');
      if (!data.cacheInvalidated) throw new Error('Redis is still unavailable. The previous cached catalogue is being kept.');
      setPendingCacheScopes([]);
      setManualMessage('Cache refresh completed. Public catalogue will update on the next edge refresh.');
      setResult(current => current ? { ...current, cacheRefreshPending: false } : current);
      announceMovieChange();
      await loadAdminMovies();
    } catch (err) {
      setManualMessage(err.message || 'Cache refresh retry failed.');
    } finally {
      setCacheRetryBusy(false);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setResult(null);
    setBusy(true);
    try {
      const response = await fetch('/api/movies', {
        method: 'POST',
        credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'import', query, category, limit }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Import request failed.');
      if (data.importedCount > 0) announceMovieChange();
      setPendingCacheScopes(data.cacheInvalidated === false ? data.cacheScopes || [] : []);
      setResult({ ...data, cacheRefreshPending: data.cacheInvalidated === false });
      await Promise.all([
        loadAdminMovies(),
        fetchCategoryOptions().then(setAvailableCategories),
      ]);
    } catch (err) { setError(err.message || 'Import failed. Please try again.'); }
    finally { setBusy(false); }
  }

  async function clearToken() {
    try { window.sessionStorage.removeItem('archive-admin-token'); } catch { /* Storage may be unavailable. */ }
    try {
      const response = await fetch('/api/movies?adminSession=1', { method: 'DELETE', credentials: 'same-origin' });
      if (!response.ok) throw new Error('Server could not end the admin session. Please retry.');
    } catch (err) {
      setError(err.message || 'Could not end the admin session. Please retry.');
      return;
    }
    setToken('');
    setAuthorized(false);
    setAdminMovies([]);
    setPendingCacheScopes([]);
    setResult(null);
    setError('');
    setManualMessage('');
  }

  return <main className="admin-shell">
    <header className="topbar">
      <a className="brand" href="/" aria-label="Reelsbox home"><span className="brand-mark">R</span><span className="brand-name">REELSBOX</span></a>
      <a className="admin-back" href="/">← BACK TO CATALOG</a>
    </header>
    {!authorized ? <section className="admin-content admin-login-only">
      <p className="eyebrow">RESTRICTED AREA</p>
      <h1>Admin<br/><em>access only.</em></h1>
      <p className="admin-copy">Enter the administrator password to unlock the movie management dashboard.</p>
      <section className="dashboard-section admin-access">
        <form className="admin-form" onSubmit={unlockDashboard}>
          <label>ADMIN PASSWORD
            <input type="password" autoComplete="current-password" value={token} onChange={e => setToken(e.target.value)} placeholder="Enter dashboard password" required />
          </label>
          <button className="admin-submit" type="submit" disabled={authBusy}>{authBusy ? 'VERIFYING…' : 'UNLOCK DASHBOARD'}</button>
        </form>
        {error && <div className="admin-message admin-error" role="alert">{error}</div>}
      </section>
    </section> : <>
      <section className="admin-content">
        <p className="eyebrow">COLLECTION MANAGEMENT</p>
        <h1>Bring films<br/><em>into the archive.</em></h1>
        <p className="admin-copy">Search Internet Archive movie records or add one video URL / a JSON array of episodes under a single poster. Duplicate imports and unsupported files are skipped.</p>
        <section className="dashboard-section maintenance-admin-panel" aria-labelledby="maintenance-heading">
          <div className="dashboard-section-heading"><p className="eyebrow">SITE AVAILABILITY</p><h2 id="maintenance-heading">Maintenance Mode</h2><p>Temporarily hide the public ReelBox catalogue without changing your videos, database records, or Cloudflare streaming Worker.</p></div>
          <div className="maintenance-admin-status"><span className={maintenance.enabled ? 'maintenance-indicator is-on' : 'maintenance-indicator'} aria-hidden="true" /><div><strong>{maintenance.enabled ? 'Public site is OFFLINE' : 'Public site is LIVE'}</strong><span>{maintenance.enabled ? 'Visitors see the maintenance screen. Admin access remains available.' : 'Visitors can browse and stream normally.'}</span></div></div>
          <label className="maintenance-message-label">VISITOR MESSAGE<textarea rows={2} maxLength={240} value={maintenance.message} onChange={event => setMaintenance(current => ({ ...current, message: event.target.value }))} /></label>
          <div className="maintenance-actions"><button className="admin-submit" type="button" onClick={() => setMaintenanceMode(!maintenance.enabled)} disabled={maintenanceBusy}>{maintenanceBusy ? 'UPDATING…' : maintenance.enabled ? 'TURN MAINTENANCE OFF' : 'TURN MAINTENANCE ON'}</button><button className="admin-clear" type="button" onClick={() => loadMaintenance()} disabled={maintenanceBusy}>REFRESH STATUS</button></div>
          {maintenanceError && <div className="admin-message admin-error" role="alert">{maintenanceError}</div>}
          <p className="admin-security">Changes apply globally without a redeploy. Public API catalogue reads are also blocked while maintenance is ON. This control requires the existing Upstash Redis connection.</p>
        </section>
        <section className="dashboard-section" id="movie-editor">
          <div className="dashboard-section-heading"><p className="eyebrow">YOUR MOVIE LIBRARY</p><h2>{editingId ? 'Edit movie' : 'Add your own movie'}</h2><p>Add one Archive.org or Cloudflare R2 (.r2.dev) video URL, or a JSON array for a series with multiple episodes.</p></div>
          <form className="admin-form" onSubmit={publishMovie}>
            <label>MOVIE TITLE<input value={manualMovie.movie_name} onChange={e => setManualMovie({...manualMovie, movie_name:e.target.value})} placeholder="Movie title" maxLength={240} required /></label>
            <div className="admin-fields">
              <label>CATEGORY<input list="reelbox-category-options" value={manualMovie.category} onChange={e => setManualMovie({...manualMovie, category:e.target.value})} placeholder="e.g. Action, Romantic, Animation, Kids Cartoon" maxLength={100} /></label>
              <label>POSTER IMAGE URL<input value={manualMovie.poster} onChange={e => setManualMovie({...manualMovie, poster:e.target.value})} placeholder="https://..." type="url" /></label>
            </div>
            <label>VIDEO LINKS — ARCHIVE.ORG / R2 URL OR JSON ARRAY
              <textarea className="admin-video-links" value={manualMovie.movie_link} onChange={e => setManualMovie({...manualMovie, movie_link:e.target.value})} placeholder={'Single video:\nhttps://archive.org/download/item/video.mp4\n\nOr multiple episodes:\n[\n  { "title": "Episode 1", "url": "https://archive.org/download/item/episode-1.mp4" },\n  { "title": "Episode 2", "url": "https://archive.org/download/item/episode-2.mp4" }\n]'} rows={8} required />
            </label>
            <p className="admin-security">Add one HTTPS Archive.org or Cloudflare R2 (.r2.dev) URL, or paste a JSON array for multiple episodes. Archive.org playback/download stays on the Worker; R2 playback is direct and R2 downloads use the Worker. Use title and url for each entry. The first link remains the legacy/default video; multiple links appear as episode tabs under the same poster.</p>
            <button className="admin-submit" type="submit" disabled={manualBusy}>{manualBusy ? 'SAVING…' : editingId ? 'SAVE MOVIE CHANGES ↗' : 'PUBLISH TO USER CATALOG ↗'}</button>
            {editingId && <button className="admin-clear" type="button" onClick={() => { setEditingId(null); setManualMovie({ movie_name: '', category: '', poster: '', movie_link: '' }); }}>CANCEL EDIT</button>}
          </form>
          {manualMessage && <div className="admin-message" role="status">{manualMessage}</div>}
          {pendingCacheScopes.length > 0 && <button className="admin-submit" type="button" onClick={retryCacheRefresh} disabled={cacheRetryBusy}>{cacheRetryBusy ? 'REFRESHING CACHE…' : 'RETRY CACHE REFRESH'}</button>}
        </section>
        <section className="dashboard-section">
          <div className="dashboard-section-heading"><p className="eyebrow">MANAGE PUBLISHED MOVIES</p><h2>Movie library</h2><p>Edit or remove movies already visible to visitors.</p></div>
          <button className="admin-submit" type="button" onClick={() => loadAdminMovies()} disabled={adminLoading}>{adminLoading ? 'LOADING…' : 'REFRESH MOVIE LIBRARY'}</button>
          <div className="admin-imported">{adminMovies.map(movie => <div key={movie.id}><strong>{movie.movie_name}</strong><span>{movie.category || 'Uncategorized'} · <button type="button" className="admin-inline" onClick={() => editMovie(movie)}>EDIT</button> · <button type="button" className="admin-inline danger" onClick={() => deleteMovie(movie.id)}>DELETE</button></span></div>)}</div>
          <p className="admin-security">{adminMovies.length} movie records loaded.</p>
        </section>
        <section className="dashboard-section">
          <div className="dashboard-section-heading"><p className="eyebrow">INTERNET ARCHIVE</p><h2>Import public archive films</h2><p>Search Internet Archive and add playable films to the same catalog.</p></div>
          <form className="admin-form" onSubmit={handleSubmit}>
            <label>SEARCH INTERNET ARCHIVE<input value={query} onChange={e => setQuery(e.target.value)} placeholder="Leave blank to browse Feature Films" maxLength={120} /></label>
            <div className="admin-fields">
              <label>CATALOG CATEGORY<input list="reelbox-category-options" value={category} onChange={e => setCategory(e.target.value)} placeholder="Feature Films" maxLength={100} /></label>
              <label>IMPORT LIMIT<select value={limit} onChange={e => setLimit(Number(e.target.value))}><option value={3}>3 films</option><option value={5}>5 films</option></select></label>
            </div>
            <button className="admin-submit" type="submit" disabled={busy}>{busy ? 'IMPORTING FILMS…' : 'SEARCH & IMPORT FILMS ↗'}</button>
          </form>
          {error && <div className="admin-message admin-error" role="alert">{error}</div>}
          {result && <section className="admin-result" aria-live="polite"><div className="admin-stats"><div><strong>{result.importedCount}</strong><span>IMPORTED</span></div><div><strong>{result.skippedCount}</strong><span>SKIPPED</span></div><div><strong>{result.totalFound}</strong><span>FOUND</span></div></div><p>{result.message}</p>{result.cacheRefreshPending && <p className="admin-message admin-error" role="alert">Movies were imported, but the public cache refresh is pending. Existing cached catalogue data remains available.</p>}{result.imported?.length > 0 && <div className="admin-imported">{result.imported.map(movie => <div key={movie.id}><strong>{movie.movie_name}</strong><span>{movie.category}</span></div>)}</div>}<a className="admin-view" href="/">VIEW PUBLIC CATALOG ↗</a></section>}
        </section>
        <datalist id="reelbox-category-options">
          {availableCategories.map(item => <option key={item} value={item} />)}
        </datalist>
        <p className="admin-security">Choose an existing category or type a new one. New categories appear in the public category bar after saving a movie.</p>
        <p className="admin-security">Admin access uses an HttpOnly, Secure session cookie. The password is not stored in browser storage and the session expires automatically.</p>
        <button className="admin-clear" type="button" onClick={clearToken}>LOCK ADMIN DASHBOARD</button>
      </section>
    </>}
    <footer><a href="/">RETURN TO CATALOG ↗</a></footer>
  </main>;
}

export default AdminPanel;
