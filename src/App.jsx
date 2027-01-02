import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { isDesktopInstallSurface, isStandaloneInstallMode } from './services/pwaInstall.js';
import { normalizeSelectedMovie, getSafeMovieLinks } from './services/movieSelection.js';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { readLocalStorage, writeLocalStorage, removeLocalStorage } from './services/safeStorage.js';
import { normalizeCatalogData, getOptimizedPosterUrl } from './services/catalogData.js';
import { normalizeHomeCatalog } from './services/catalogShelves.js';
import { CATALOG_EDGE_URL, MOVIE_CHANGE_KEY, fetchCatalogRevision } from './services/catalogClient.js';
import { buildArchivePlaybackSources, getArchiveFastStartAlternative, getArchiveItemFileName, getArchiveItemIdentifier, getArchiveVideoCandidates, groupArchiveSeasons, getFailoverResumeTime, getStartupFallbackPlan, rankArchiveDatanodeSources, matchSignedArchivePlaybackSource, shouldRecoverFromBufferWait, shouldRenderArchiveEmbed, isBrowserPlayableArchiveFileName } from './services/archivePlayback.js';

const imageFallback = 'https://placehold.co/480x720/171717/f5f5f5?text=No+Poster';
const INSTALL_CHECK_INTERVAL = 7 * 24 * 60 * 60 * 1000;

function revealAppShell() {
  document.documentElement.classList.add('reelbox-app-ready');
  document.getElementById('reelbox-boot')?.remove();
}

function requestSignal(signal, timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!signal) return timeoutSignal;
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeoutSignal]);
  }

  // Older TV browsers do not implement AbortSignal.timeout/any. Keep request
  // cancellation and a bounded timeout with the older AbortController API.
  if (typeof AbortController !== 'function') return signal || undefined;
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
  controller.signal.addEventListener('abort', () => window.clearTimeout(timeoutId), { once: true });
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

function getArchiveEmbedUrl(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (host !== 'archive.org' && !host.endsWith('.archive.org')) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const route = parts[0];
    if (!['download', 'details', 'embed'].includes(route) || !parts[1]) return null;
    const identifier = decodeURIComponent(parts[1]);
    const embed = new URL('https://archive.org/embed/' + encodeURIComponent(identifier));
    if (route === 'download' && parts.length > 2) {
      const filename = decodeURIComponent(parts.slice(2).join('/'));
      embed.searchParams.set('file', filename);
    }
    embed.searchParams.set('autoplay', '1');
    return embed.toString();
  } catch { return null; }
}

const VIDEO_MIME_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mpeg4: 'video/mp4',
};

function getVideoMimeType(source) {
  try {
    const extension = new URL(source).pathname.split('.').pop().toLowerCase();
    return VIDEO_MIME_TYPES[extension] || '';
  } catch { return ''; }
}

function isDirectVideoUrl(source) {
  return Boolean(getVideoMimeType(source));
}

async function resolveArchivePlaybackSources(source, signal) {
  const directSource = isDirectVideoUrl(source) ? source : null;
  const identifier = getArchiveItemIdentifier(source);
  if (!identifier) {
    return {
      sources: directSource ? [{ server: 'ARCHIVE', url: directSource }] : [],
      identifier: null, metadata: null, seasons: [], selectedEpisode: null,
    };
  }

  // A direct MP4 URL is an explicit playback choice. Start it immediately; discover
  // storage-host alternatives and episode metadata in the background so the first frame
  // never waits on Archive.org's metadata API.
  if (directSource) {
    const fileName = getArchiveItemFileName(directSource);
    const metadataPromise = fetch('https://archive.org/metadata/' + encodeURIComponent(identifier), {
      headers: { Accept: 'application/json' },
      cache: 'force-cache',
      signal,
    }).then(response => response.ok ? response.json() : null).catch(() => null);
    return {
      sources: [{ server: 'ARCHIVE', url: directSource, fileName }],
      identifier, metadata: null, metadataPromise, seasons: [], selectedEpisode: null,
    };
  }

  // One cached item-metadata request is needed to discover Archive storage hosts and any episodes.

  try {
    // The item-level metadata response contains its file list plus d1/d2 and dir, so one request
    // provides the episode catalogue and both direct storage-server routes.
    const metadataUrl = 'https://archive.org/metadata/' + encodeURIComponent(identifier);
    const response = await fetch(metadataUrl, {
      headers: { Accept: 'application/json' },
      cache: 'force-cache',
      signal,
    });
    if (!response.ok) throw new Error('Archive metadata unavailable');
    const metadata = await response.json();
    const files = Array.isArray(metadata.files) ? metadata.files : [];
    const seasons = groupArchiveSeasons(files);

    if (seasons.length) {
      const selectedEpisode = seasons[0].episodes[0];
      return {
        sources: await rankArchiveDatanodeSources(buildArchivePlaybackSources(metadata, identifier, selectedEpisode.file)),
        identifier,
        metadata,
        seasons,
        selectedEpisode,
      };
    }

    const candidates = getArchiveVideoCandidates(files).slice(0, 3);
    const sources = (await Promise.all(candidates.map(file =>
      rankArchiveDatanodeSources(buildArchivePlaybackSources(metadata, identifier, file.name))
    ))).flat();
    if (directSource && !sources.some(item => item.url === directSource)) {
      sources.push({ server: 'DIRECT', url: directSource, fileName: null });
    }
    if (sources.length) {
      return {
        sources: sources.slice(0, 10),
        identifier,
        metadata,
        seasons: [],
        selectedEpisode: null,
      };
    }
    return {
      sources: directSource ? [{ server: 'ARCHIVE', url: directSource }] : [],
      identifier, metadata, seasons: [], selectedEpisode: null,
    };
  } catch {
    return {
      sources: directSource ? [{ server: 'ARCHIVE', url: directSource }] : [],
      identifier, metadata: null, seasons: [], selectedEpisode: null,
    };
  }
}

function readHomeCatalogSnapshot() {
  let payload = null;
  try {
    payload = typeof window !== 'undefined' ? window.__REELBOX_HOME_CATALOG__ || null : null;
  } catch { /* The browser bootstrap is an optional speed-up. */ }
  if (!payload) {
    try {
      const cached = readLocalStorage('reelbox-home-shelves-v2');
      payload = cached ? JSON.parse(cached) : null;
    } catch { payload = null; }
  }
  if (!payload) return null;
  const normalized = normalizeHomeCatalog(payload);
  return normalized.shelves.length ? normalized : null;
}

async function fetchCatalogData(searchParams, signal) {
  const params = new URLSearchParams(searchParams);
  const isHome = !params.get('q') && !params.get('category') && Number(params.get('offset') || 0) === 0;
  if (isHome) {
    params.set('grouped', '1');
    params.set('shelfLimit', '8');
    params.set('catalogShape', '5');
  }
  const query = params.toString();

  // index.html starts the grouped home request before the main application bundle downloads.
  // One cached Worker response contains every category's first eight films.
  const earlyHomeRequest = isHome && typeof window !== 'undefined'
    ? window.__REELBOX_HOME_CATALOG_PROMISE__
    : null;
  if (earlyHomeRequest) {
    try {
      const earlyData = await earlyHomeRequest;
      if (window.__REELBOX_HOME_CATALOG_PROMISE__ === earlyHomeRequest) {
        window.__REELBOX_HOME_CATALOG_PROMISE__ = null;
      }
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      if (earlyData && typeof earlyData === 'object') {
        return isHome
          ? { data: normalizeHomeCatalog(earlyData), grouped: true }
          : { data: normalizeCatalogData(earlyData), grouped: false };
      }
    } catch (error) {
      if (window.__REELBOX_HOME_CATALOG_PROMISE__ === earlyHomeRequest) {
        window.__REELBOX_HOME_CATALOG_PROMISE__ = null;
      }
      if (signal?.aborted || error.name === 'AbortError') throw error;
      /* The early Worker request has already failed; continue directly to Vercel. */
    }
  } else {
    try {
      const response = await fetch(CATALOG_EDGE_URL + '/catalog' + (query ? '?' + query : ''), {
        headers: { Accept: 'application/json' },
        signal: requestSignal(signal, 7000),
      });
      if (response.ok) {
        const payload = await response.json();
        return isHome
          ? { data: normalizeHomeCatalog(payload), grouped: true }
          : { data: normalizeCatalogData(payload), grouped: false };
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      /* Catalogue listings may only come from the published database API. */
    }
  }

  try {
    const response = await fetch('/api/movies' + (query ? '?' + query : ''), {
      headers: { Accept: 'application/json' },
      signal: requestSignal(signal, 7000),
    });
    if (response.ok) {
      const payload = await response.json();
      return isHome
        ? { data: normalizeHomeCatalog(payload), grouped: true }
        : { data: normalizeCatalogData(payload, { forceDirectArchive: true }), grouped: false };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    /* Do not substitute public Archive.org search results for the Admin-published catalogue. */
  }

  throw new Error('The published movie catalogue is temporarily unavailable. Please try again shortly.');
}

function CategoryShelf({ shelf, shelfIndex, eagerPosterCount, compactPosters, onMovieClick, onViewAll }) {
  const trackRef = useRef(null);
  const scroll = direction => {
    const track = trackRef.current;
    if (!track) return;
    track.scrollBy({
      left: direction * Math.max(track.clientWidth * 0.82, 220),
      behavior: 'smooth',
    });
  };

  return <section className="category-shelf" aria-label={shelf.category + ' movies'}>
    <div className="category-shelf-heading">
      <div className="category-shelf-title">
        <h3>{shelf.category}</h3>
        <span>{shelf.total} FILMS</span>
      </div>
      <div className="category-shelf-actions">
        <button className="shelf-scroll-button" type="button" onClick={() => scroll(-1)} aria-label={'Scroll ' + shelf.category + ' left'}>‹</button>
        <button className="shelf-scroll-button" type="button" onClick={() => scroll(1)} aria-label={'Scroll ' + shelf.category + ' right'}>›</button>
        <button className="view-all-button" type="button" onClick={() => onViewAll(shelf.category)}>VIEW ALL <span aria-hidden="true">→</span></button>
      </div>
    </div>
    <div className="shelf-track" ref={trackRef} role="list" aria-label={shelf.category + ' films'}>
      {shelf.movies.map((movie, index) => <button
        className="shelf-movie-card"
        type="button"
        role="listitem"
        key={movie.id}
        onClick={() => onMovieClick(movie)}
        aria-label={'Play ' + movie.movie_name}
      >
        <span className="poster-wrap">
          <img
            src={getOptimizedPosterUrl(movie.poster, { compact: compactPosters }) || imageFallback}
            alt=""
            width="480"
            height="720"
            loading={shelfIndex === 0 && index < eagerPosterCount ? 'eager' : 'lazy'}
            fetchPriority={shelfIndex === 0 && index < 2 ? 'high' : 'auto'}
            decoding="async"
            onError={event => { event.currentTarget.src = imageFallback; }}
          />
          <span className="play-badge">▶</span>
        </span>
        <span className="movie-meta">
          <strong>{movie.movie_name}</strong>
          <small>{shelf.category}</small>
        </span>
      </button>)}
    </div>
  </section>;
}


function MoviePlayerModal({
  selected,
  onClose,
  playback,
  setPlayback,
  archiveMedia,
  onChangeSeason,
  onChangeEpisode,
  compactPosters,
  videoLinks,
  selectedEpisodeIndex,
  onSelectEpisode,
}) {
  // Keep every movie-specific calculation inside the player boundary. A malformed
  // legacy item or an unexpected player state must not crash the catalogue screen.
  const selectedVideoLink = videoLinks[selectedEpisodeIndex]?.url || selected?.movie_link || '';
  const archivePlayerUrl = getArchiveEmbedUrl(selectedVideoLink);
  const sources = Array.isArray(playback?.sources) ? playback.sources : [];
  const sourceListKey = JSON.stringify(sources.map(source => [source?.url || '', source?.fileName || '', source?.server || '']));
  const seasons = Array.isArray(archiveMedia?.seasons) ? archiveMedia.seasons : [];
  const activeSeason = seasons.find(item => String(item.season) === archiveMedia.selectedSeason) || null;
  const activeArchiveEpisode = activeSeason?.episodes.find(item =>
    String(item.season) + ':' + item.episode === archiveMedia.selectedEpisodeKey
  ) || null;
  const downloadFileName = activeArchiveEpisode?.file || sources[0]?.fileName || getArchiveItemFileName(selectedVideoLink) || '';
  const mediaSigningKey = String(selected?.id || '') + '|' + selectedEpisodeIndex + '|' + downloadFileName;
  const [signedMedia, setSignedMedia] = useState(null);
  const [signingRetry, setSigningRetry] = useState(0);
  const activeSignedMedia = signedMedia?.key === mediaSigningKey ? signedMedia : null;
  const signedSources = Array.isArray(activeSignedMedia?.streamSources) ? activeSignedMedia.streamSources : [];
  const activePlaybackSource = sources[playback?.index] || null;
  // D1/D2 probes may reorder unsigned sources after an earlier signing response.
  // Match signed tickets by their stable source identity, never by array position.
  const activeVideoSource = matchSignedArchivePlaybackSource(activePlaybackSource, signedSources);
  const downloadEndpoint = activeSignedMedia?.downloadUrl || '';
  const selectedPoster = getOptimizedPosterUrl(selected?.poster, { compact: compactPosters }) || selected?.poster || undefined;
  const activeSourceKey = activeVideoSource ? activeVideoSource.url : '';
  const [loadedSourceKey, setLoadedSourceKey] = useState('');
  const [manualPlayRequired, setManualPlayRequired] = useState(false);
  const [playerError, setPlayerError] = useState('');
  const [failedSourceKeys, setFailedSourceKeys] = useState([]);
  const videoRef = useRef(null);
  const stallTimerRef = useRef(null);
  const metadataLoaded = Boolean(activeSourceKey) && loadedSourceKey === activeSourceKey;

  useEffect(() => {
    if (!selected?.id || !sources.length || !downloadFileName) {
      setSignedMedia(null);
      return undefined;
    }
    const controller = new AbortController();
    // Keep the last valid signed source mounted while metadata adds mirror URLs.
    // This avoids resetting the video playhead just because a fallback URL arrived.
    setPlayerError('');
    const requestPayload = {
      id: String(selected.id),
      episodeIndex: selectedEpisodeIndex,
      fileName: downloadFileName,
      sources: sources.map(source => ({
        server: source.server,
        fileName: source.fileName,
        url: source.url,
      })),
    };
    fetch('/api/movies?action=media-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(requestPayload),
      signal: controller.signal,
    })
      .then(async response => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(payload?.streamSources) || !payload.streamSources.length || !payload.downloadUrl) {
          throw new Error(payload?.error || 'Secure video URLs could not be created.');
        }
        return payload;
      })
      .then(payload => {
        if (controller.signal.aborted) return;
        setSignedMedia(current => {
          const existing = current?.key === mediaSigningKey ? current.streamSources || [] : [];
          // Put the latest response first so its order is authoritative; retain
          // older valid mirrors only as fallback tickets for unchanged identities.
          const merged = [...payload.streamSources];
          for (const source of existing) {
            const duplicate = merged.some(item => item.server === source.server && item.fileName === source.fileName);
            if (!duplicate) merged.push(source);
          }
          return {
            key: mediaSigningKey,
            streamSources: merged,
            downloadUrl: payload.downloadUrl,
            expiresIn: payload.expiresIn,
          };
        });
        setPlayback(current => current.status === 'resolving' ? { ...current, status: 'ready' } : current);
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        setPlayerError(error?.message || 'Secure media service is temporarily unavailable.');
        setPlayback(current => ({ ...current, status: 'error' }));
      });
    return () => controller.abort();
  }, [selected?.id, selectedEpisodeIndex, downloadFileName, sourceListKey, signingRetry]);

  useEffect(() => {
    setManualPlayRequired(false);
    setPlayerError('');
  }, [activeSourceKey]);

  useEffect(() => {
    setFailedSourceKeys([]);
  }, [sourceListKey]);

  // Do not let a stalled edge request leave the player loading forever.
  useEffect(() => {
    if (!activeVideoSource || metadataLoaded) return undefined;
    // Playback stays on Archive.org only: rotate through its assigned storage
    // mirrors, then fall back to Archive's own embedded player.
    const timer = window.setTimeout(() => {
      const plan = getStartupFallbackPlan({
        hasNextSource: playback.index + 1 < sources.length,
      });
      if (plan === 'next-source') {
        setPlayback(current => ({ ...current, index: current.index + 1, resumeAt: 0 }));
      }
      // A timeout is not proof that every MP4 is fatally broken. Keep the
      // native player mounted on the last source and wait for its media error.
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [activeSourceKey, activeVideoSource, metadataLoaded, playback.index, playback.proxyFallback, sources.length]);

  // A native MP4 can start with a small buffer and then stall. Retry the next
  // direct Archive host after a sustained stall, preserving the current playhead.
  useEffect(() => () => {
    if (stallTimerRef.current) window.clearTimeout(stallTimerRef.current);
  }, [activeSourceKey]);

  const handleBufferWait = event => {
    const video = event.currentTarget;
    if (!shouldRecoverFromBufferWait({ seeking: video.seeking, paused: video.paused, readyState: video.readyState, started: Boolean(video.dataset.reelboxStarted) })) return;
    if (stallTimerRef.current) window.clearTimeout(stallTimerRef.current);
    const waitingSource = activeSourceKey;
    stallTimerRef.current = window.setTimeout(() => {
      if (!video.isConnected || !shouldRecoverFromBufferWait({ seeking: video.seeking, paused: video.paused, readyState: video.readyState, started: Boolean(video.dataset.reelboxStarted) })) return;
      const resumeAt = getFailoverResumeTime(video.currentTime, video.duration);
      setPlayback(current => {
        if (current.sources?.[current.index]?.url !== waitingSource) return current;
        return current.index + 1 < current.sources.length
          ? { ...current, index: current.index + 1, resumeAt }
          : current;
      });
    }, 5000);
  };

  const clearBufferWait = () => {
    if (stallTimerRef.current) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  };

  const handleManualPlay = () => {
    const video = videoRef.current;
    if (!video) return;
    const attempt = video.play();
    if (attempt && typeof attempt.then === 'function') {
      attempt.then(() => {
        setManualPlayRequired(false);
        setPlayerError('');
      }).catch(() => {
        setPlayerError('Playback is still blocked by the browser. Use the video controls to retry.');
      });
    }
  };

  const retryPlayback = () => {
    setSignedMedia(null);
    setSigningRetry(value => value + 1);
    setLoadedSourceKey('');
    setManualPlayRequired(false);
    setPlayerError('');
    setPlayback(current => ({ ...current, status: 'ready', index: 0, resumeAt: 0 }));
  };

  return <section className="player-modal" role="dialog" aria-modal="true" aria-label={selected.movie_name} onClick={event => event.stopPropagation()}>
    <div className="player-modal-top player-modal-top-clean">
      <button className="close" onClick={onClose} aria-label="Close player">×</button>
    </div>
    {videoLinks.length > 1 && <div className="episode-tabs" role="tablist" aria-label="Movie episodes">
      {videoLinks.map((link, index) => <button
        key={link.url}
        type="button"
        role="tab"
        aria-selected={selectedEpisodeIndex === index}
        className={selectedEpisodeIndex === index ? 'episode-tab active' : 'episode-tab'}
        onClick={() => onSelectEpisode(index)}
      >{link.title || 'Episode ' + (index + 1)}</button>)}
    </div>}
    <div className="video-frame player-stage">
      {playback.status === 'idle' || playback.status === 'resolving' || !activeVideoSource
        ? <div className="player-loading" role="status"><span className="player-spinner" /><strong>Starting playback…</strong><small>Connecting to your video source. This may take a moment.</small></div>
        : playback.status === 'error'
          ? <div className="player-unavailable" role="alert">
              <strong>Video playback could not start.</strong>
              <span>{playerError || 'The direct and fallback video sources are unavailable right now.'}</span>
              <button type="button" className="player-retry-button" onClick={retryPlayback}>RETRY PLAYBACK</button>
            </div>
          : activeVideoSource && playback.status !== 'fallback'
            ? <>
                <video className="player-video" ref={videoRef} key={activeVideoSource.url} controls autoPlay playsInline preload={(typeof navigator !== 'undefined' && (navigator.connection?.saveData || /(?:slow-2g|2g|3g)/.test(navigator.connection?.effectiveType || ''))) ? 'metadata' : 'auto'} poster={selectedPoster}
                  onLoadedMetadata={event => {
                    if (playback.resumeAt > 0) {
                      event.currentTarget.currentTime = getFailoverResumeTime(playback.resumeAt, event.currentTarget.duration);
                      setPlayback(current => ({ ...current, resumeAt: 0 }));
                    }
                  }}
                  onLoadedData={event => {
                    setLoadedSourceKey(activeSourceKey);
                    const video = event.currentTarget;
                    if (video.paused) {
                      const playAttempt = video.play();
                      if (playAttempt && typeof playAttempt.catch === 'function') {
                        playAttempt.catch(error => {
                          if (!video.isConnected) return;
                          if (error?.name === 'NotAllowedError') {
                            setPlayerError('Your browser blocked automatic playback. Tap Play to start the video.');
                            setManualPlayRequired(true);
                            return;
                          }
                          setPlayback(current => current.index + 1 < current.sources.length
                            ? { ...current, index: current.index + 1, resumeAt: getFailoverResumeTime(video.currentTime, video.duration) }
                            : current);
                        });
                      }
                    }
                  }}
                  onCanPlay={() => setLoadedSourceKey(activeSourceKey)}
                  onPlaying={event => {
                    event.currentTarget.dataset.reelboxStarted = '1';
                    clearBufferWait();
                    setLoadedSourceKey(activeSourceKey);
                    setManualPlayRequired(false);
                    setPlayerError('');
                  }}
                  onSeeking={event => {
                    // User scrubbing is normal browser activity, not a stalled source.
                    // Cancel pending mirror failover so it cannot overwrite the seek target.
                    clearBufferWait();
                    event.currentTarget.dataset.reelboxSeeking = '1';
                  }}
                  onSeeked={event => {
                    delete event.currentTarget.dataset.reelboxSeeking;
                    clearBufferWait();
                  }}
                  onWaiting={handleBufferWait}
                  onStalled={handleBufferWait}
                  onError={event => {
                    clearBufferWait();
                    const resumeAt = getFailoverResumeTime(event.currentTarget.currentTime, event.currentTarget.duration);
                    setFailedSourceKeys(current => current.includes(activeSourceKey) ? current : [...current, activeSourceKey]);
                    setPlayback(current => current.index + 1 < current.sources.length
                      ? { ...current, index: current.index + 1, resumeAt }
                      : shouldRenderArchiveEmbed([...failedSourceKeys, activeSourceKey], current.sources.length)
                        ? { ...current, status: 'fallback' }
                        : { ...current, status: 'error' });
                  }}>
                  <source src={activeVideoSource.url} type="video/mp4" />
                </video>
                {manualPlayRequired && <button type="button" className="player-manual-play" onClick={handleManualPlay}>
                  <span aria-hidden="true">▶</span>
                  <strong>PLAY VIDEO</strong>
                  <small>{playerError}</small>
                </button>}
              </>
            : playback.status === 'fallback' && archivePlayerUrl
              ? <iframe key={archivePlayerUrl} title={selected.movie_name + ' — Internet Archive fallback player'} src={archivePlayerUrl} width="640" height="480" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowFullScreen loading="eager" referrerPolicy="strict-origin-when-cross-origin" />
              : <div className="player-unavailable"><strong>This video could not start in the player.</strong><span>Please try again later. The original file address is not displayed.</span><button type="button" className="player-retry-button" onClick={retryPlayback}>RETRY PLAYBACK</button></div>}
    </div>
    {seasons.length > 0 && activeSeason && <div className="episode-controls" aria-label="Season and episode selection">
      <label>SEASON
        <select value={archiveMedia.selectedSeason} onChange={event => onChangeSeason(event.target.value)} aria-label="Select season">
          {seasons.map(item => <option key={item.season} value={String(item.season)}>Season {item.season}</option>)}
        </select>
      </label>
      <label>EPISODE
        <select value={archiveMedia.selectedEpisodeKey} onChange={event => onChangeEpisode(event.target.value)} aria-label="Select episode">
          {activeSeason.episodes.map(episode => <option key={String(episode.season) + ':' + episode.episode} value={String(episode.season) + ':' + episode.episode}>
            E{String(episode.episode).padStart(2, '0')} · {episode.title}
          </option>)}
        </select>
      </label>
    </div>}
    <div className="player-info"><div><h2>{selected.movie_name}</h2></div><div className="download-action"><a className="download-button" href={downloadEndpoint || undefined} aria-disabled={!downloadEndpoint} aria-label={'Download ' + selected.movie_name}>
        <svg className="download-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 3v11m0 0 4-4m-4 4-4-4M4 17v3h16v-3" /></svg>
        <span>DOWNLOAD VIDEO</span>
      </a><strong className="download-instructions">To download dual-audio movies, click DOWNLOAD VIDEO.</strong></div></div>
  </section>;
}

function MovieBrowser() {
  const [initialCatalog] = useState(() => readHomeCatalogSnapshot());
  const compactPosters = typeof window !== 'undefined' && (
    window.innerWidth <= 620 ||
    window.navigator?.connection?.saveData === true ||
    /(?:slow-2g|2g|3g)/.test(window.navigator?.connection?.effectiveType || '')
  );
  const eagerPosterCount = typeof window !== 'undefined' && window.innerWidth <= 620 ? 2 : 4;
  const [homeShelves, setHomeShelves] = useState(() => initialCatalog?.shelves || []);
  const [movies, setMovies] = useState([]);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState(() => typeof window !== 'undefined' && typeof window.__REELBOX_PENDING_QUERY__ === 'string' ? window.__REELBOX_PENDING_QUERY__ : '');
  const [debouncedQuery, setDebouncedQuery] = useState(() => typeof window !== 'undefined' && typeof window.__REELBOX_PENDING_QUERY__ === 'string' ? window.__REELBOX_PENDING_QUERY__.trim() : '');
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState(null);
  const [selectedEpisodeIndex, setSelectedEpisodeIndex] = useState(0);
  const [playback, setPlayback] = useState({ status: 'idle', sources: [], index: 0 });
  const [archiveMedia, setArchiveMedia] = useState({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
  const [loading, setLoading] = useState(() => !initialCatalog);
  const hasCatalogRef = useRef(Boolean(initialCatalog?.shelves.length));
  const [error, setError] = useState('');
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [installPrompt, setInstallPrompt] = useState(null);
  const [showInstallNotice, setShowInstallNotice] = useState(false);
  const [installHelp, setInstallHelp] = useState(false);

  function selectMovie(candidate) {
    let movie = null;
    try {
      movie = normalizeSelectedMovie(candidate);
    } catch {
      // A stale or partially-written catalogue row must not crash the whole app.
    }
    if (!movie) {
      setError('This film has an invalid or unavailable playback link');
      return;
    }
    setError('');
    setSelectedEpisodeIndex(0);
    setArchiveMedia({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
    setPlayback({ status: 'resolving', sources: [], index: 0 });
    setSelected(movie);
  }

  function selectMovieEpisode(index) {
    const links = getSafeMovieLinks(selected);
    if (!Number.isInteger(index) || index < 0 || index >= links.length || index === selectedEpisodeIndex) return;
    setSelectedEpisodeIndex(index);
    setArchiveMedia({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
    setPlayback({ status: 'resolving', sources: [], index: 0 });
  }

  const pageSize = 24;
  const params = useMemo(() => {
    const p = new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize) });
    if (debouncedQuery) p.set('q', debouncedQuery);
    if (category) p.set('category', category);
    return p.toString();
  }, [debouncedQuery, category, page]);

  useEffect(() => {
    const normalized = query.trim();
    if (!normalized) {
      setDebouncedQuery('');
      return undefined;
    }
    const timeoutId = window.setTimeout(() => setDebouncedQuery(normalized), 250);
    return () => window.clearTimeout(timeoutId);
  }, [query]);

  useEffect(() => {
    const syncBootSearch = () => {
      const pending = typeof window.__REELBOX_PENDING_QUERY__ === 'string' ? window.__REELBOX_PENDING_QUERY__ : '';
      setQuery(pending);
    };
    syncBootSearch();
    window.addEventListener('reelbox:boot-search', syncBootSearch);
    return () => window.removeEventListener('reelbox:boot-search', syncBootSearch);
  }, []);

  const activeSeason = archiveMedia.seasons.find(item => String(item.season) === archiveMedia.selectedSeason) || null;

  function startEpisode(episode) {
    if (!archiveMedia.metadata || !archiveMedia.identifier || !episode) return;
    setArchiveMedia(current => ({
      ...current,
      selectedSeason: String(episode.season),
      selectedEpisodeKey: String(episode.season) + ':' + episode.episode,
    }));
    setPlayback({
      status: 'ready',
      sources: buildArchivePlaybackSources(archiveMedia.metadata, archiveMedia.identifier, episode.file),
      index: 0,
      resumeAt: 0,
    });
  }

  function changeSeason(value) {
    const season = archiveMedia.seasons.find(item => String(item.season) === value);
    if (season?.episodes[0]) startEpisode(season.episodes[0]);
  }

  function changeEpisode(value) {
    const episode = activeSeason?.episodes.find(item => String(item.season) + ':' + item.episode === value);
    if (episode) startEpisode(episode);
  }

  useEffect(() => {
    let active = true;
    let checking = false;
    let currentRevision = null;
    const controller = new AbortController();

    // Poll only the small global revision pointer. The full public catalogue is
    // fetched again only after an Admin publish/edit/delete/import advances it.
    const checkRevision = async () => {
      if (!active || checking || document.visibilityState === 'hidden') return;
      checking = true;
      try {
        const revision = await fetchCatalogRevision(controller.signal);
        if (!active || !revision) return;
        if (currentRevision === null) {
          currentRevision = revision;
        } else if (revision !== currentRevision) {
          currentRevision = revision;
          setCatalogRefresh(value => value + 1);
        }
      } catch { /* Keep the last good catalogue if the revision service is temporarily unavailable. */ }
      finally { checking = false; }
    };

    const pollId = window.setInterval(checkRevision, 5000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkRevision();
    };
    const onStorage = event => {
      if (event.key === MOVIE_CHANGE_KEY) checkRevision();
    };
    let channel = null;
    try { if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel('reelbox-movies'); }
    catch { /* BroadcastChannel is optional; revision polling covers other devices. */ }
    if (channel) channel.onmessage = event => {
      if (event.data?.type === 'changed') checkRevision();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('storage', onStorage);
    checkRevision();

    return () => {
      active = false;
      controller.abort();
      window.clearInterval(pollId);
      channel?.close();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    // A valid local snapshot is already enough to show the complete app shell.
    // Revalidate in the background without keeping the static boot screen over it.
    if (initialCatalog?.shelves.length) revealAppShell();
    let active = true;
    const controller = new AbortController();
    const homeRequest = !debouncedQuery && !category && page === 0;
    if (!hasCatalogRef.current || !homeRequest) setLoading(true);
    setError('');
    fetchCatalogData(new URLSearchParams(params), controller.signal)
      .then(({ data, grouped }) => {
        if (!active) return;
        if (grouped) {
          const homeCatalog = normalizeHomeCatalog(data);
          setHomeShelves(homeCatalog.shelves);
          setMovies([]);
          setTotal(homeCatalog.total);
          if (homeCatalog.shelves.length) {
            writeLocalStorage('reelbox-home-shelves-v2', JSON.stringify(homeCatalog));
          }
        } else {
          const safeCatalog = normalizeCatalogData(data);
          setMovies(safeCatalog.movies);
          setTotal(safeCatalog.total);
        }
        hasCatalogRef.current = true;
        revealAppShell();
      })
      .catch(e => {
        if (active && e.name !== 'AbortError') {
          setError(e.message);
          if (!hasCatalogRef.current) revealAppShell();
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [params, catalogRefresh, debouncedQuery, category, page]);

  useEffect(() => {
    if (movies.length) revealAppShell();
  }, [movies.length]);

  useEffect(() => {
    const openPendingCategory = () => {
      const pending = window.__REELBOX_PENDING_CATEGORY__;
      if (typeof pending !== 'string' || !pending.trim()) return;
      window.__REELBOX_PENDING_CATEGORY__ = null;
      setPage(0);
      setCategory(pending);
    };
    openPendingCategory();
    window.addEventListener('reelbox:boot-category-selected', openPendingCategory);
    return () => window.removeEventListener('reelbox:boot-category-selected', openPendingCategory);
  }, []);

  useEffect(() => {
    const openPendingMovie = () => {
      const pending = window.__REELBOX_PENDING_MOVIE__;
      if (!pending || typeof pending !== 'object') return;
      // The boot screen has its own cache and can render before the React catalogue
      // finishes loading. Do not wait for `movies`/`homeShelves`: the clicked card
      // already contains the complete movie record needed to open the player.
      window.__REELBOX_PENDING_MOVIE__ = null;
      selectMovie(pending);
    };
    openPendingMovie();
    window.addEventListener('reelbox:boot-movie-selected', openPendingMovie);
    return () => window.removeEventListener('reelbox:boot-movie-selected', openPendingMovie);
  }, [movies, homeShelves]);

  useEffect(() => {
    let active = true;
    const desktop = isDesktopInstallSurface(window);
    const isStandalone = () => isStandaloneInstallMode(window);

    const checkInstallState = async () => {
      if (!active || !desktop || isStandalone()) {
        setShowInstallNotice(false);
        return;
      }

      let installed = readLocalStorage('reelbox-pwa-installed') === '1';
      if (typeof navigator.getInstalledRelatedApps === 'function') {
        try {
          const relatedApps = await navigator.getInstalledRelatedApps();
          // Prefer the browser's current install inventory over a stale local marker.
          installed = relatedApps.some(app => app.platform === 'webapp');
        } catch {
          // Fall back to the appinstalled event marker when the browser blocks this API.
        }
      }
      if (!active) return;

      if (installed) {
        writeLocalStorage('reelbox-pwa-installed', '1');
        setShowInstallNotice(false);
        return;
      }

      const dismissedUntil = Number(readLocalStorage('reelbox-install-dismissed-until') || 0);
      if (Date.now() >= dismissedUntil) setShowInstallNotice(true);
    };

    const onBeforeInstall = event => {
      event.preventDefault();
      setInstallPrompt(event);
      if (active && desktop && !isStandalone()) {
        const dismissedUntil = Number(readLocalStorage('reelbox-install-dismissed-until') || 0);
        if (Date.now() >= dismissedUntil) setShowInstallNotice(true);
      }
    };
    const onInstalled = () => {
      setInstallPrompt(null);
      setShowInstallNotice(false);
      setInstallHelp(false);
      writeLocalStorage('reelbox-pwa-installed', '1');
      removeLocalStorage('reelbox-install-dismissed-until');
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    try {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
          .then(registration => registration.update().catch(() => {}))
          .catch(() => {});
      }
    } catch {
      // Service workers are optional and must not prevent catalogue rendering.
    }
    checkInstallState();
    return () => {
      active = false;
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  async function installReelbox() {
    if (!installPrompt) { setShowInstallNotice(false); setInstallHelp(true); return; }
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice?.outcome === 'accepted') { setShowInstallNotice(false); setInstallPrompt(null); }
  }

  function dismissInstallNotice() {
    setShowInstallNotice(false);
    writeLocalStorage('reelbox-install-dismissed-until', Date.now() + INSTALL_CHECK_INTERVAL);
  }

  function updateSearch(nextQuery) {
    setPage(0);
    setQuery(nextQuery);
  }

  function updateCategory(nextCategory) {
    setPage(0);
    setCategory(nextCategory);
  }

  const showHomeShelves = !category && !debouncedQuery && page === 0 && homeShelves.length > 0;

  function openCategory(categoryName) {
    setQuery('');
    setDebouncedQuery('');
    setPage(0);
    setCategory(categoryName);
  }

  useEffect(() => {
    if (!selected) {
      setPlayback({ status: 'idle', sources: [], index: 0 });
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    setArchiveMedia({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
    setPlayback({ status: 'resolving', sources: [], index: 0 });
    const videoLinks = getSafeMovieLinks(selected);
    const selectedVideoLink = videoLinks[selectedEpisodeIndex]?.url || selected.movie_link;
    resolveArchivePlaybackSources(selectedVideoLink, controller.signal)
      .then(media => {
        if (!active) return;
        const episode = media.selectedEpisode;
        setArchiveMedia({
          identifier: media.identifier,
          metadata: media.metadata,
          seasons: media.seasons,
          selectedSeason: episode ? String(episode.season) : '',
          selectedEpisodeKey: episode ? String(episode.season) + ':' + episode.episode : '',
        });
        const selectedFileName = getArchiveItemFileName(selectedVideoLink);
        const unsupportedNativeFormat = Boolean(selectedFileName) && !isBrowserPlayableArchiveFileName(selectedFileName);
        setPlayback(media.sources.length
          ? { status: 'ready', sources: media.sources, index: 0 }
          // Archive's embed can handle formats the browser's native MP4 element
          // cannot. Keep MP4 discovery/network failures as a visible error.
          : unsupportedNativeFormat
            ? { status: 'fallback', sources: [], index: 0 }
            : { status: 'error', sources: [], index: 0 });
        if (media.metadataPromise && media.identifier) {
          media.metadataPromise.then(async metadata => {
            if (!active || !Array.isArray(metadata?.files)) return;
            const seasons = groupArchiveSeasons(metadata.files);
            setArchiveMedia(current => ({
              ...current,
              metadata,
              seasons,
              selectedSeason: current.selectedSeason || (seasons[0] ? String(seasons[0].season) : ''),
              selectedEpisodeKey: current.selectedEpisodeKey || (seasons[0]?.episodes[0]
                ? String(seasons[0].episodes[0].season) + ':' + seasons[0].episodes[0].episode
                : ''),
            }));
            const fileName = media.sources[0]?.fileName;
            if (!fileName || !metadata.files.some(file => file.name === fileName)) return;
            const fastStartFile = getArchiveFastStartAlternative(metadata.files, fileName);
            const alternatives = await rankArchiveDatanodeSources([
              ...(fastStartFile
                ? buildArchivePlaybackSources(metadata, media.identifier, fastStartFile.name)
                : []),
              ...buildArchivePlaybackSources(metadata, media.identifier, fileName),
            ]);
            // Keep the immediate URL first. Queue the matching fast-start MP4 and
            // direct Archive storage-host routes next so failover never touches a Worker.
            setPlayback(current => {
              const retained = current.sources.slice(0, current.index + 1);
              const extra = alternatives.filter(option => !retained.some(item => item.url === option.url));
              const combined = [...retained, ...extra];
              // Metadata may arrive after the first URL has already failed.
              // Resume on the next newly-discovered Archive mirror, not the failed URL.
              const recovering = current.status === 'fallback' || current.status === 'error';
              const nextIndex = recovering && current.index + 1 < combined.length
                ? current.index + 1
                : current.index;
              return { ...current, status: 'ready', sources: combined, index: nextIndex };
            });
          }).catch(() => {
            // Metadata enrichment is optional; the already-open video remains playable.
          });
        }
      })
      .catch(() => {
        if (active) setPlayback({ status: 'fallback', sources: [], index: 0 });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selected?.id, selected?.movie_link, selected?.movie_links, selectedEpisodeIndex]);

  useEffect(() => {
    if (!selected) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, [selected]);

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') setSelected(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return <main className="shell">
    <header className="topbar">
      <a className="brand" href="/" aria-label="ReelBox home"><img className="brand-mark-image" src="/branding/reelbox-mark.svg" width="38" height="38" alt="" decoding="async"/><span className="brand-name">ReelBox</span></a>
      <label className="search-box topbar-search"><span aria-hidden="true">⌕</span><input type="search" enterKeyHint="search" autoComplete="off" value={query} onChange={e => updateSearch(e.target.value)} placeholder="Search movies..." aria-label="Search movies"/></label>
      <nav className="top-nav"><a className="admin-tab" href="/admin">ADMIN</a></nav>
    </header>
    <section className="catalog">
      <div className="section-heading">
        <div>
          <p className="eyebrow">{showHomeShelves ? 'THE COLLECTION' : category ? 'CATEGORY COLLECTION' : 'SEARCH RESULTS'}</p>
          <h2>{category || (showHomeShelves ? 'Browse by category' : 'Browse films')}</h2>
        </div>
        {category && <button className="category-back-button" type="button" onClick={() => updateCategory('')}>← ALL CATEGORIES</button>}
      </div>
      {error && <div className="notice error">{error}. Please try again shortly.</div>}
      {showHomeShelves
        ? <div className="category-shelves">
            {homeShelves.map((shelf, shelfIndex) => <CategoryShelf
              key={shelf.category.toLocaleLowerCase('en')}
              shelf={shelf}
              shelfIndex={shelfIndex}
              eagerPosterCount={eagerPosterCount}
              compactPosters={compactPosters}
              onMovieClick={selectMovie}
              onViewAll={openCategory}
            />)}
          </div>
        : loading ? <div className="grid catalog-grid">{Array.from({length:12},(_,i)=><div className="skeleton-card" key={i}/>)}</div>
        : movies.length ? <div className="grid catalog-grid">{movies.map((movie,index)=><button className="movie-card" key={movie.id} onClick={()=>selectMovie(movie)}>
          <span className="poster-wrap"><img src={getOptimizedPosterUrl(movie.poster, { compact: compactPosters }) || imageFallback} alt="" width="480" height="720" loading={index < eagerPosterCount ? 'eager' : 'lazy'} fetchPriority={index < 2 ? 'high' : 'auto'} decoding="async" onError={e=>{e.currentTarget.src=imageFallback}}/><span className="play-badge">▶</span></span>
          <span className="movie-meta"><strong>{movie.movie_name}</strong><small>{movie.category || 'UNCATEGORIZED'}</small></span>
        </button>)}</div>
        : !error && <div className="empty"><span>✳</span><h3>No films found</h3><p>Try another title or category.</p></div>}
      {!showHomeShelves && <div className="pagination"><button disabled={page===0 || loading} onClick={()=>setPage(p=>Math.max(0,p-1))}>← Previous</button><span>PAGE {page+1} OF {Math.max(1,Math.ceil(total/pageSize))}</span><button disabled={loading || (page+1)*pageSize>=total} onClick={()=>setPage(p=>p+1)}>Next →</button></div>}
    </section>
    {showInstallNotice && <div className="install-prompt-backdrop" role="presentation">
      <section className="install-prompt" role="dialog" aria-modal="true" aria-label="Install ReelBox on your desktop">
        <button className="install-dismiss" type="button" onClick={dismissInstallNotice} aria-label="Not now">×</button>
        <span className="install-mark">R</span>
        <div className="install-copy"><strong>Get ReelBox on your desktop</strong><span>Install the ReelBox app for a one-click shortcut and a dedicated app window.</span></div>
        <button className="install-action" type="button" onClick={installReelbox}>INSTALL REELBOX</button>
        <button className="install-later" type="button" onClick={dismissInstallNotice}>NOT NOW</button>
      </section>
    </div>}
    {installHelp && <div className="install-help-backdrop" role="presentation" onClick={() => setInstallHelp(false)}>
      <section className="install-help" role="dialog" aria-modal="true" aria-label="Install Reelbox instructions" onClick={e => e.stopPropagation()}>
        <button className="install-dismiss" type="button" onClick={() => setInstallHelp(false)} aria-label="Close">×</button>
        <p className="eyebrow">REELBOX APP</p><h2>Add Reelbox to your device</h2>
        <p>In Chrome or Edge, use the install icon in the address bar, or open the browser menu and choose <strong>Install ReelBox</strong> / <strong>Apps → Install this site as an app</strong>. In Safari on macOS, choose <strong>File → Add to Dock</strong>.</p>
        <button className="install-action" type="button" onClick={() => setInstallHelp(false)}>GOT IT</button>
      </section>
    </div>}
    {selected && <div className="modal-backdrop" role="presentation" onClick={() => setSelected(null)}>
      <ErrorBoundary
        key={String(selected.id) + ':' + selected.movie_link}
        resetKey={String(selected.id) + ':' + selected.movie_link}
        fallback={<section className="player-modal player-render-fallback" role="alert" onClick={event => event.stopPropagation()}>
          <div className="player-unavailable">
            <strong>This video panel hit a temporary display error.</strong>
            <p>Your ReelBox catalogue is still available. The original video address is not displayed.</p>
            <div className="player-error-actions">
              <button type="button" onClick={() => setSelected(null)}>CLOSE PLAYER</button>
            </div>
          </div>
        </section>}
      >
        <MoviePlayerModal
          selected={selected}
          onClose={() => setSelected(null)}
          playback={playback}
          setPlayback={setPlayback}
          archiveMedia={archiveMedia}
          onChangeSeason={changeSeason}
          onChangeEpisode={changeEpisode}
          compactPosters={compactPosters}
          videoLinks={getSafeMovieLinks(selected)}
          selectedEpisodeIndex={selectedEpisodeIndex}
          onSelectEpisode={selectMovieEpisode}
        />
      </ErrorBoundary>
    </div>}
  </main>;
}


const AdminPanel = lazy(() => import('./AdminPanel.jsx'));

function AppLockScreen({ unavailable = false }) {
  useEffect(() => {
    document.documentElement.classList.add('reelbox-app-ready');
    document.getElementById('reelbox-boot')?.remove();
  }, []);
  return <main className="app-lock-screen">
    <section className="app-lock-card" role="alert">
      <span className="app-lock-mark">R</span>
      <p className="eyebrow">REELBOX ACCESS CONTROL</p>
      <h1>{unavailable ? 'Access check unavailable.' : 'The app is locked.'}</h1>
      <p>{unavailable
        ? 'ReelBox cannot verify access right now. Public access stays disabled until the Admin access service is available.'
        : 'This public app has been locked by its administrator. Sign in to the Admin Dashboard to reopen it.'}</p>
      <a className="app-lock-link" href="/admin">ADMIN LOGIN</a>
      {unavailable && <button className="app-lock-retry" type="button" onClick={() => window.location.reload()}>RETRY ACCESS CHECK</button>}
    </section>
  </main>;
}

function AppAccessGate() {
  const [access, setAccess] = useState('checking');

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const checkAccess = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch('/api/movies?appLock=1', {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(3000) : undefined,
        });
        if (!response.ok) throw new Error('Access check failed');
        const data = await response.json();
        if (typeof data.locked !== 'boolean') throw new Error('Invalid access response');
        if (active) setAccess(data.locked ? 'locked' : 'open');
      } catch {
        if (active) setAccess('unavailable');
      } finally {
        inFlight = false;
      }
    };
    checkAccess();
    const interval = window.setInterval(checkAccess, 5000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  if (access === 'locked') return <AppLockScreen />;
  if (access === 'unavailable') return <AppLockScreen unavailable />;
  if (access !== 'open') return <main className="app-lock-screen"><p className="eyebrow">VERIFYING REELBOX ACCESS…</p></main>;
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
  return window.location.pathname === '/admin'
    ? <Suspense fallback={<main className="admin-shell" aria-busy="true"><p className="eyebrow">LOADING ADMIN…</p></main>}><AdminPanel /></Suspense>
    : <AppAccessGate />;
}
