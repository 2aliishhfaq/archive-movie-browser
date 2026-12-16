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
  const [appLocked, setAppLocked] = useState(null);
  const [appLockBusy, setAppLockBusy] = useState(false);
  const [appLockError, setAppLockError] = useState('');
  const [appLockMessage, setAppLockMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetchCategoryOptions(controller.signal).then(setAvailableCategories).catch(() => {});
    return () => controller.abort();
  }, []);

  async function loadAppLock(authToken = token) {
    if (!authToken.trim()) return;
    setAppLockError('');
    try {
      const response = await fetch('/api/movies?appLock=1', {
        headers: { Authorization: 'Bearer ' + authToken.trim() },
        cache: 'no-store',
      });
      const data = await response.json();
      if (!response.ok || typeof data.locked !== 'boolean') throw new Error(data.error || 'Could not read app lock status.');
      setAppLocked(data.locked);
    } catch (err) {
      setAppLocked(null);
      setAppLockError(err.message || 'Could not read app lock status.');
    }
  }

  async function toggleAppLock() {
    if (!token.trim() || appLockBusy || appLocked === null) return;
    const action = appLocked ? 'unlock' : 'lock';
    setAppLockBusy(true);
    setAppLockError('');
    setAppLockMessage('');
    try {
      const response = await fetch('/api/movies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() },
        body: JSON.stringify({ action: 'app-lock', locked: action === 'lock' }),
      });
      const data = await response.json();
      if (!response.ok || typeof data.locked !== 'boolean') throw new Error(data.error || 'Could not update app lock.');
      setAppLocked(data.locked);
      setAppLockMessage(data.locked
        ? 'Public ReelBox is locked. Visitors must sign in through the Admin Dashboard before the app can be reopened.'
        : 'Public ReelBox is unlocked and available to visitors.');
    } catch (err) {
      setAppLockError(err.message || 'Could not update app lock.');
      await loadAppLock();
    } finally {
      setAppLockBusy(false);
    }
  }

  async function loadAdminMovies(authToken = token) {
    if (!authToken.trim()) return;
    setAdminLoading(true);
    try {
      const response = await fetch('/api/movies?admin=1&limit=500&offset=0', { headers: { Authorization: 'Bearer ' + authToken.trim() } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load movie library.');
      setAdminMovies(data.movies || []);
    } catch (err) { setError(err.message || 'Could not load movie library.'); }
    finally { setAdminLoading(false); }
  }

  useEffect(() => {
    const saved = window.sessionStorage.getItem('archive-admin-token');
    if (!saved) return;
    fetch('/api/movies?admin=1&limit=1', { headers: { Authorization: 'Bearer ' + saved } })
      .then(response => {
        if (!response.ok) throw new Error('Admin session expired.');
        setToken(saved);
        setAuthorized(true);
        loadAdminMovies(saved);
        loadAppLock(saved);
      })
      .catch(() => window.sessionStorage.removeItem('archive-admin-token'));
  }, []);

  async function unlockDashboard(event) {
    event.preventDefault();
    setError('');
    setAuthBusy(true);
    try {
      const authToken = token.trim();
      const response = await fetch('/api/movies?admin=1&limit=1', { headers: { Authorization: 'Bearer ' + authToken } });
      if (!response.ok) throw new Error('Incorrect password. Access denied.');
      window.sessionStorage.setItem('archive-admin-token', authToken);
      setAuthorized(true);
      await Promise.all([loadAdminMovies(authToken), loadAppLock(authToken)]);
    } catch (err) { setError(err.message || 'Could not verify password.'); }
    finally { setAuthBusy(false); }
  }

  async function deleteMovie(id) {
    if (!window.confirm('Delete this movie from the public catalogue?')) return;
    try {
      const response = await fetch('/api/movies', { method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() }, body: JSON.stringify({ id }) });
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
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() },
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
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() },
        body: JSON.stringify({ action: 'refresh-cache', cacheScopes: pendingCacheScopes }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Cache refresh retry failed.');
      if (!data.cacheInvalidated) throw new Error('Redis is still unavailable. The previous cached catalogue is being kept.');
      setPendingCacheScopes([]);
      setManualMessage('Cache refresh completed. Active visitors will pick up the latest catalogue within a few seconds.');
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
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() },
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

  function clearToken() {
    window.sessionStorage.removeItem('archive-admin-token');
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
        <section className="dashboard-section app-lock-dashboard" aria-live="polite">
          <div className="dashboard-section-heading"><p className="eyebrow">SITE ACCESS CONTROL</p><h2>Public app lock</h2>
            <p>Lock the public ReelBox for visitors. Admin sign-in remains available, and only an authenticated Admin can unlock it again.</p>
          </div>
          <div className="app-lock-dashboard-status">
            <span className={appLocked === true ? 'app-lock-indicator is-locked' : appLocked === false ? 'app-lock-indicator is-open' : 'app-lock-indicator is-unknown'} />
            <strong>{appLocked === true ? 'PUBLIC APP LOCKED' : appLocked === false ? 'PUBLIC APP UNLOCKED' : 'CHECKING APP STATUS…'}</strong>
          </div>
          <button className={appLocked ? 'admin-clear app-lock-action' : 'admin-submit app-lock-action'} type="button"
            onClick={toggleAppLock} disabled={appLockBusy || appLocked === null}>
            {appLockBusy ? 'UPDATING ACCESS…' : appLocked ? 'UNLOCK PUBLIC APP' : 'LOCK PUBLIC APP'}
          </button>
          {appLockError && <div className="admin-message admin-error" role="alert">{appLockError}</div>}
          {appLockMessage && <div className="admin-message" role="status">{appLockMessage}</div>}
        </section>
        <section className="dashboard-section" id="movie-editor">
          <div className="dashboard-section-heading"><p className="eyebrow">YOUR MOVIE LIBRARY</p><h2>{editingId ? 'Edit movie' : 'Add your own movie'}</h2><p>Add one Archive.org URL for a single film, or a JSON array for a series with multiple episodes.</p></div>
          <form className="admin-form" onSubmit={publishMovie}>
            <label>MOVIE TITLE<input value={manualMovie.movie_name} onChange={e => setManualMovie({...manualMovie, movie_name:e.target.value})} placeholder="Movie title" maxLength={240} required /></label>
            <div className="admin-fields">
              <label>CATEGORY<input list="reelbox-category-options" value={manualMovie.category} onChange={e => setManualMovie({...manualMovie, category:e.target.value})} placeholder="e.g. Action, Romantic, Animation, Kids Cartoon" maxLength={100} /></label>
              <label>POSTER IMAGE URL<input value={manualMovie.poster} onChange={e => setManualMovie({...manualMovie, poster:e.target.value})} placeholder="https://..." type="url" /></label>
            </div>
            <label>VIDEO LINKS — SINGLE URL OR JSON ARRAY
              <textarea className="admin-video-links" value={manualMovie.movie_link} onChange={e => setManualMovie({...manualMovie, movie_link:e.target.value})} placeholder={'Single video:\nhttps://archive.org/download/item/video.mp4\n\nOr multiple episodes:\n[\n  { "title": "Episode 1", "url": "https://archive.org/download/item/episode-1.mp4" },\n  { "title": "Episode 2", "url": "https://archive.org/download/item/episode-2.mp4" }\n]'} rows={8} required />
            </label>
            <p className="admin-security">Add one HTTPS Archive.org URL for a normal movie, or paste a JSON array for multiple episodes. Use title and url for each entry. The first link remains the legacy/default video; multiple links appear as episode tabs under the same poster.</p>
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
        <p className="admin-security">Dashboard access is verified by the server. This session is stored only in the current browser tab.</p>
        <button className="admin-clear" type="button" onClick={clearToken}>LOCK ADMIN DASHBOARD</button>
      </section>
    </>}
    <footer><a href="/">RETURN TO CATALOG ↗</a></footer>
  </main>;
}

export default AdminPanel;
