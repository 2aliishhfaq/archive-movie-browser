[stdout cut: the last 4000 of 66663 bytes]
on className="player-modal player-render-fallback" role="alert" onClick={event => event.stopPropagation()}>
          <div className="player-unavailable">
            <strong>This video panel hit a temporary display error.</strong>
            <p>Your ReelBox catalogue is still available. Close this panel or open the film directly.</p>
            <div className="player-error-actions">
              <a href={selected.movie_link} target="_blank" rel="noreferrer">OPEN ON INTERNET ARCHIVE</a>
              <button type="button" onClick={closeSelectedMovie}>CLOSE PLAYER</button>
            </div>
          </div>
        </section>}
      >
        <MoviePlayerModal
          selected={selected}
          onClose={closeSelectedMovie}
          playback={playback}
          setPlayback={setPlayback}
          archiveMedia={archiveMedia}
          onChangeSeason={changeSeason}
          onChangeEpisode={changeEpisode}
          compactPosters={compactPosters}
          videoLinks={normalizeMovieLinks(selected.movie_links, selected.movie_link)}
          selectedEpisodeIndex={selectedEpisodeIndex}
          onSelectEpisode={selectMovieEpisode}
          onPlaybackReady={() => { playbackReadyRef.current = true; }}
        />
      </ErrorBoundary>
    </div>}
  </main>;
}


const AdminPanel = lazy(() => import('./AdminPanel.jsx'));

function PublicMaintenanceGate() {
  // Maintenance is opt-in: the normal catalogue remains the default UI.
  // Only an explicit server response { enabled: true } replaces it.
  const [status, setStatus] = useState({ enabled: false, message: '' });

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const check = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch('/api/movies?maintenance=1&_=' + Date.now(), {
          cache: 'no-store',
          headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        });
        if (!response.ok) throw new Error('Maintenance status unavailable');
        const data = await response.json();
        if (active && typeof data.enabled === 'boolean') {
          setStatus({ enabled: data.enabled, message: data.message || '' });
        }
      } catch {
        // A status-check/network error is not an admin activation. Do not show
        // the maintenance page unless the API explicitly confirms enabled=true.
      } finally {
        inFlight = false;
        if (active) revealAppShell();
      }
    };
    check();
    const interval = window.setInterval(check, 30_000);
    const onFocus = () => check();
    window.addEventListener('focus', onFocus);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  if (status.enabled) return <main className="maintenance-screen"><div className="maintenance-card"><span className="maintenance-mark">R</span><p className="eyebrow">REELBOX · TEMPORARILY OFFLINE</p><h1>We’ll be right back.</h1><p>{status.message}</p><span className="maintenance-status">Maintenance in progress</span><a href="/admin">Administrator access</a></div></main>;
  return <MovieBrowser />;
}

export default function App() {
  useEffect(() => {
    // Keep the one-shot crash guard until the app has been stable for a while.
    // This avoids repeated reloads when a lazy screen or catalogue request fails late.
    const stableTimer = window.setTimeout(() => {
      try {
        window.sessionStorage.removeItem('reelbox-root-recovery-v1');
        window.sessionStorage.removeItem('reelbox-root-crash-v1');
      } catch { /* Recovery markers are optional. */ }
    }, 30_000);
    return () => window.clearTimeout(stableTimer);
  }, []);
  return isAdminPath(window.location.pathname)
    ? <Suspense fallback={<main className="admin-shell" aria-busy="true"><p className="eyebrow">LOADING ADMIN…</p></main>}><AdminPanel /></Suspense>
    : <PublicMaintenanceGate />;
}