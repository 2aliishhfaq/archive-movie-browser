import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ARCHIVE_STREAM_PROXY, addArchiveStreamProxyFallbacks, getArchiveDownloadProxyUrl, prefersEdgeStreamProxy, isArchiveWorkerCircuitOpen, recordArchiveWorkerFailure, recordArchiveWorkerSuccess } from './services/archiveStream.js';
import { isAdminPath } from './services/appRoutes.js';
import { normalizeSelectedMovie } from './services/movieSelection.js';
import { normalizeMovieLinks } from './services/movieLinks.js';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { readLocalStorage, writeLocalStorage, removeLocalStorage } from './services/safeStorage.js';
import { normalizeCatalogData, getOptimizedPosterUrl } from './services/catalogData.js';
import { normalizeHomeCatalog } from './services/catalogShelves.js';
import { CATALOG_EDGE_URL, MOVIE_CHANGE_KEY } from './services/catalogClient.js';
import { advanceArchivePlaybackSource, buildArchivePlaybackSources, getArchiveDirectDownloadUrl, getArchiveItemFileName, getArchiveItemIdentifier, getArchiveVideoCandidates, getLowBandwidthArchiveVideoCandidate, getArchivePlaybackFileCandidates, getAdaptivePlaybackRecoveryDelays, groupArchiveSeasons, getFailoverResumeTime, rankArchiveDatanodeSources } from './services/archivePlayback.js';
import { clearWatchProgress, createWatchProgressId, formatWatchTime, readWatchProgress, saveWatchProgress } from './services/watchProgress.js';
import AdBanner from './components/AdBanner.jsx';
import { buildDownloadFilename } from '../shared/downloadFilename.js';

const imageFallback = 'https://placehold.co/480x720/171717/f5f5f5?text=No+Poster';
const INSTALL_CHECK_INTERVAL = 24 * 60 * 60 * 1000;
// Archive MP4s can have large front-loaded moov indexes; allow slow but healthy
// metadata reads to finish before treating a route as stalled.
const LARGE_MP4_STARTUP_BUDGET_MS = 90_000;

function revealAppShell() {
  document.documentElement.classList.add('reelbox-app-ready');
  document.getElementById('reelbox-boot')?.remove();
}

function requestSignal(signal, timeoutMs) {
  const timeoutSignal = typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : null;
  if (!signal) return timeoutSignal || undefined;
  if (!timeoutSignal || typeof AbortSignal.any !== 'function') return signal;
  return AbortSignal.any([signal, timeoutSignal]);
}

function makeArchiveDownloadUrl(identifier, filename) {
  return 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' +
    filename.split('/').map(encodeURIComponent).join('/');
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

const archivePreconnectedOrigins = new Set();

/** Warm the exact Archive storage origin before the video element requests media bytes. */
function preconnectArchiveMedia(source) {
  try {
    const url = new URL(source);
    if (url.protocol !== 'https:' || !(url.hostname === 'archive.org' || url.hostname.endsWith('.archive.org') || url.hostname === new URL(ARCHIVE_STREAM_PROXY).hostname)) return;
    if (archivePreconnectedOrigins.has(url.origin)) return;
    archivePreconnectedOrigins.add(url.origin);
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = url.origin;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
    const dns = document.createElement('link');
    dns.rel = 'dns-prefetch';
    dns.href = '//' + url.hostname;
    document.head.appendChild(dns);
  } catch { /* Connection hints must never block playback. */ }
}

async function resolveArchivePlaybackSources(source, signal) {
  const directSource = isDirectVideoUrl(source) ? source : null;
  const identifier = getArchiveItemIdentifier(source);
  if (!identifier) {
    return { sources: directSource ? addArchiveStreamProxyFallbacks([{ server: 'DIRECT', url: directSource }]) : [], identifier: null, metadata: null, seasons: [], selectedEpisode: null };
  }

  // A direct MP4 URL is an explicit playback choice. Start it immediately; discover
  // storage-host alternatives and episode metadata in the background so the first frame
  // never waits on Archive.org's metadata API.
  if (directSource) {
    const fileName = getArchiveItemFileName(directSource);
    const metadataPromise = fetch('https://archive.org/metadata/' + encodeURIComponent(identifier), {
      headers: { Accept: 'application/json' },
      cache: 'force-cache',
      signal: requestSignal(signal, 12_000),
    }).then(response => response.ok ? response.json() : null).catch(() => null);
    return {
      // Start immediately. On Save-Data / 2G / 3G, prefer the Worker route but
      // retain the original Archive CDN URL as the first fallback.
      sources: addArchiveStreamProxyFallbacks([{ server: 'ARCHIVE', url: directSource, fileName }]),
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
      signal: requestSignal(signal, 12_000),
    });
    if (!response.ok) throw new Error('Archive metadata unavailable');
    const metadata = await response.json();
    const files = Array.isArray(metadata.files) ? metadata.files : [];
    const seasons = groupArchiveSeasons(files);

    if (seasons.length) {
      const selectedEpisode = seasons[0].episodes[0];
      const preferEdge = prefersEdgeStreamProxy();
      const preferredSources = addArchiveStreamProxyFallbacks(
        buildArchivePlaybackSources(metadata, identifier, selectedEpisode.file)
      );
      const lowBandwidthFile = getLowBandwidthArchiveVideoCandidate(files, selectedEpisode.file);
      const lowBandwidthSources = lowBandwidthFile
        ? addArchiveStreamProxyFallbacks(buildArchivePlaybackSources(metadata, identifier, lowBandwidthFile.name))
        : [];
      const preferLowBandwidth = preferEdge && lowBandwidthSources.length > 0;
      return {
        sources: (preferLowBandwidth
          ? [...lowBandwidthSources, ...preferredSources]
          : [...preferredSources, ...lowBandwidthSources]).slice(0, 10),
        identifier,
        metadata,
        seasons,
        selectedEpisode,
      };
    }

    // On constrained links, put the exact same movie's 512kb derivative first.
    // Keep the normal quality ranking unchanged on stronger connections.
    const preferLowBandwidth = prefersEdgeStreamProxy();
    const orderedCandidates = getArchivePlaybackFileCandidates(files, {
      preferLowBandwidth,
      limit: 4,
    });
    const sources = orderedCandidates.flatMap(file => addArchiveStreamProxyFallbacks(
      buildArchivePlaybackSources(metadata, identifier, file.name)
    ));
    if (directSource && !sources.some(item => item.url === directSource)) {
      sources.push(...addArchiveStreamProxyFallbacks([{ server: 'DIRECT', url: directSource, fileName: null }]));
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
      sources: directSource ? addArchiveStreamProxyFallbacks([{ server: 'ARCHIVE', url: directSource }]) : [],
      identifier, metadata, seasons: [], selectedEpisode: null,
    };
  } catch {
    return {
      sources: directSource ? addArchiveStreamProxyFallbacks([{ server: 'ARCHIVE', url: directSource }]) : [],
      identifier, metadata: null, seasons: [], selectedEpisode: null,
    };
  }
}

async function fetchArchiveCatalog(searchParams, signal) {
  if (searchParams.get('categories') === '1') {
    return { data: { categories: ['Archive.org'] } };
  }

  const limit = Math.min(24, Math.max(1, Number.parseInt(searchParams.get('limit') || '24', 10) || 24));
  const offset = Math.max(0, Number.parseInt(searchParams.get('offset') || '0', 10) || 0);
  const query = String(searchParams.get('q') || '').trim().slice(0, 100)
    .replace(/["\\[\\]{}:*]/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();

  const searchUrl = new URL('https://archive.org/advancedsearch.php');
  searchUrl.searchParams.set('q', query ? 'mediatype:movies AND (' + query + ')' : 'mediatype:movies');
  searchUrl.searchParams.append('fl[]', 'identifier');
  searchUrl.searchParams.append('fl[]', 'title');
  searchUrl.searchParams.set('rows', String(limit));
  searchUrl.searchParams.set('page', String(Math.floor(offset / limit) + 1));
  searchUrl.searchParams.set('output', 'json');
  searchUrl.searchParams.append('sort[]', 'downloads desc');

  const searchResponse = await fetch(searchUrl.toString(), { headers: { Accept: 'application/json' }, signal: requestSignal(signal, 9000) });
  if (!searchResponse.ok) throw new Error('Archive.org search unavailable');
  const searchData = await searchResponse.json();
  const docs = searchData?.response?.docs || [];
  const movies = [];

  // Resolve exact playback files for only the first four results. Remaining cards use
  // Archive.org's own details player, limiting metadata calls during provider outages.
  for (let index = 0; index < docs.length; index += 4) {
    const batch = await Promise.all(docs.slice(index, index + 4).map(async (doc, batchIndex) => {
      const identifier = String(doc.identifier || '').trim();
      if (!/^[a-zA-Z0-9._-]{1,200}$/.test(identifier)) return null;
      let movieLink = 'https://archive.org/details/' + encodeURIComponent(identifier);
      if (index + batchIndex < 2) {
        try {
          const metadataResponse = await fetch('https://archive.org/metadata/' + encodeURIComponent(identifier), {
            headers: { Accept: 'application/json' },
            signal: requestSignal(signal, 6000),
          });
          if (metadataResponse.ok) {
            const metadataData = await metadataResponse.json();
            const file = getArchiveVideoCandidates(metadataData.files)[0] || null;
            if (file) movieLink = makeArchiveDownloadUrl(identifier, file.name);
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          /* Details embed remains playable if file metadata is unavailable. */
        }
      }
      return {
        id: 'archive-' + identifier,
        movie_name: String(doc.title || identifier).trim().slice(0, 240),
        category: 'Archive.org',
        poster: 'https://archive.org/services/img/' + encodeURIComponent(identifier),
        movie_link: movieLink,
        direct_archive: movieLink.includes('/details/'),
      };
    }));
    movies.push(...batch.filter(Boolean));
  }

  return { data: { movies, total: Number(searchData?.response?.numFound || movies.length), limit, offset } };
}

function readHomeCatalogSnapshot() {
  let payload = null;
  try {
    payload = typeof window !== 'undefined' ? window.__REELBOX_HOME_CATALOG__ || null : null;
  } catch { /* The browser bootstrap is an optional speed-up. */ }
  if (!payload) {
    try {
      const cached = readLocalStorage('reelbox-home-shelves-v1');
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
      /* Cloudflare quota/network failures fall through to Vercel, then Archive.org. */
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
    /* Vercel Hobby limits/outages fall through to Archive.org. */
  }

  const fallback = await fetchArchiveCatalog(params, signal);
  return isHome
    ? { data: normalizeHomeCatalog(fallback.data), grouped: true }
    : { data: normalizeCatalogData(fallback.data), grouped: false };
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
        <span>{shelf.total} {Number(shelf.total) === 1 ? 'FILM' : 'FILMS'}</span>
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
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          const cards = Array.from(event.currentTarget.parentElement?.querySelectorAll('.shelf-movie-card') || []);
          const index = cards.indexOf(event.currentTarget);
          const next = cards[index + (event.key === 'ArrowRight' ? 1 : -1)];
          if (next) { event.preventDefault(); next.focus(); }
        }}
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
  onPlaybackReady,
}) {
  const videoRef = useRef(null);
  const startupRecoveryTimerRef = useRef(null);
  const stallRecoveryTimerRef = useRef(null);
  const activeWatchContextRef = useRef({ progressId: '' });
  const lastProgressWriteRef = useRef({ progressId: '', at: 0 });
  const [resumeOffer, setResumeOffer] = useState({ progressId: '', record: null, checked: false });
  const [playerStatus, setPlayerStatus] = useState('loading');
  const [hasPlayedFrame, setHasPlayedFrame] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [mediaErrorDetails, setMediaErrorDetails] = useState('');
  const [downloadState, setDownloadState] = useState('idle');
  const lastPlayableSourcesRef = useRef({ sources: [], index: 0 });
  const clearRecoveryTimers = useCallback(() => {
    if (startupRecoveryTimerRef.current !== null) window.clearTimeout(startupRecoveryTimerRef.current);
    if (stallRecoveryTimerRef.current !== null) window.clearTimeout(stallRecoveryTimerRef.current);
    startupRecoveryTimerRef.current = null;
    stallRecoveryTimerRef.current = null;
  }, []);
  const advanceStreamSource = useCallback(sourceUrl => {
    clearRecoveryTimers();
    const video = videoRef.current;
    const failedSource = playback?.sources?.find(source => source?.url === sourceUrl);
    const mediaError = video?.error || null;
    const diagnostics = {
      mediaError: mediaError ? { code: mediaError.code, message: mediaError.message || '' } : null,
      readyState: video?.readyState ?? null,
      networkState: video?.networkState ?? null,
      route: failedSource?.server || 'UNKNOWN',
      url: sourceUrl,
      proxyError: null,
    };
    const debugPlayback = new URLSearchParams(window.location.search).get('debug') === '1';
    console.warn('[ReelBox playback recovery]', diagnostics);
    setMediaErrorDetails('');

    const continueFailover = () => {
      setPlayback(current => {
        if (isArchiveWorkerCircuitOpen() && current?.sources?.some(source => source?.server === 'CLOUDFLARE-WORKER')) {
          const directSources = current.sources.filter(source => source?.server !== 'CLOUDFLARE-WORKER');
          console.warn('[ReelBox stream circuit] Worker routes skipped; retrying direct Archive sources.');
          return directSources.length
            ? { ...current, status: 'ready', sources: directSources, index: 0, resumeAt: getFailoverResumeTime(video?.currentTime, video?.duration) }
            : { ...current, status: 'fallback', sources: [], index: 0, resumeAt: 0 };
        }
        return advanceArchivePlaybackSource(current, sourceUrl, video?.currentTime, video?.duration);
      });
    };

    if (failedSource?.server === 'CLOUDFLARE-WORKER' || sourceUrl.includes('/stream/')) {
      (async () => {
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 9000);
        try {
          const response = await fetch(sourceUrl, { method: 'GET', headers: { Range: 'bytes=0-1' }, cache: 'no-store', mode: 'cors', signal: controller.signal });
          diagnostics.httpStatus = response.status;
          diagnostics.proxyError = response.headers.get('X-Proxy-Error') || null;
          diagnostics.contentType = response.headers.get('Content-Type') || null;
          let body = '';
          if (!response.ok || diagnostics.proxyError) {
            try { body = (await response.clone().text()).slice(0, 1200); } catch { /* Status/header classification remains available. */ }
          }
          const failure = recordArchiveWorkerFailure({ status: response.status, proxyError: diagnostics.proxyError, body });
          if (response.ok) recordArchiveWorkerSuccess();
          if (debugPlayback) { diagnostics.circuit = failure; setMediaErrorDetails(JSON.stringify(diagnostics, null, 2)); }
          console.warn('[ReelBox stream probe]', { status: response.status, proxyError: diagnostics.proxyError, circuitOpened: failure.opened });
          try { await response.body?.cancel(); } catch { /* Diagnostic only. */ }
        } catch (error) {
          const failure = recordArchiveWorkerFailure({ networkError: true });
          diagnostics.probeError = error?.name === 'AbortError' ? 'Probe timed out after 9 seconds' : (error?.message || String(error));
          if (debugPlayback) { diagnostics.circuit = failure; setMediaErrorDetails(JSON.stringify(diagnostics, null, 2)); }
          console.warn('[ReelBox stream probe failed]', { error: diagnostics.probeError, circuitOpened: failure.opened });
        } finally {
          window.clearTimeout(timeoutId);
          continueFailover();
        }
      })();
      return;
    }
    if (debugPlayback) setMediaErrorDetails(JSON.stringify(diagnostics, null, 2));
    continueFailover();
  }, [clearRecoveryTimers, playback?.index, playback?.sources, setMediaErrorDetails, setPlayerStatus, setPlayback]);

  const scheduleStallRecovery = useCallback((video, sourceUrl) => {
    if (!video || video.paused || video.ended || !sourceUrl) return;
    if (stallRecoveryTimerRef.current !== null) window.clearTimeout(stallRecoveryTimerRef.current);
    const connection = typeof navigator !== 'undefined' ? navigator.connection : null;
    const { stall } = getAdaptivePlaybackRecoveryDelays(connection);
    // Initial metadata/first-frame buffering for multi-GB files needs a generous
    // budget; after playback starts, allow a slower-network stall window too.
    const stallBudget = video.readyState < 2
      ? LARGE_MP4_STARTUP_BUDGET_MS
      : hasPlayedFrame ? 5_000 : Math.max(stall, 30_000);
    stallRecoveryTimerRef.current = window.setTimeout(() => {
      const currentVideo = videoRef.current;
      if (!currentVideo || currentVideo.paused || currentVideo.ended || currentVideo.readyState >= 3) return;
      advanceStreamSource(sourceUrl);
    }, stallBudget);
  }, [advanceStreamSource, hasPlayedFrame]);

  // Native HTML5 media owns Range requests and buffering. Startup and stall
  // recovery are bounded so a slow but progressing MP4 index is not mistaken for failure.

  // Keep every movie-specific calculation inside the player boundary. A malformed
  // legacy item or an unexpected player state must not crash the catalogue screen.
  const selectedVideoLink = videoLinks[selectedEpisodeIndex]?.url || selected?.movie_link || '';
  const activeVideoSource = playback?.sources?.[playback?.index] || null;
  useEffect(() => {
    // A new movie or episode starts a fresh first-frame lifecycle. Source failovers
    // for the same item deliberately retain the last-frame visibility state.
    setHasPlayedFrame(false);
    setIsBuffering(false);
  }, [selected?.id, selectedVideoLink]);
  if (Array.isArray(playback?.sources) && playback.sources.length > 0) {
    lastPlayableSourcesRef.current = { sources: playback.sources, index: playback.index || 0 };
  }
  const retryPlayback = () => {
    clearRecoveryTimers();
    const saved = lastPlayableSourcesRef.current;
    if (!saved.sources.length) return;
    const video = videoRef.current;
    setMediaErrorDetails('');
    setPlayerStatus('loading');
    setPlayback(current => ({ ...current, status: 'ready', sources: saved.sources, index: 0, resumeAt: Number.isFinite(video?.currentTime) ? video.currentTime : current.resumeAt || 0 }));
  };
  // Download the exact active MP4/episode, not a details-page URL or old source.
  // This canonical Archive.org URL transfers the file directly, bypassing Worker bytes.
  const downloadUrl = getArchiveDirectDownloadUrl(
    selectedVideoLink,
    activeVideoSource?.fileName || getArchiveItemFileName(selectedVideoLink) || ''
  );
  const downloadSeason = archiveMedia?.seasons?.find(item => String(item.season) === String(archiveMedia.selectedSeason)) || null;
  const downloadEpisode = downloadSeason?.episodes?.find(item =>
    String(item.season) + ':' + item.episode === String(archiveMedia.selectedEpisodeKey)
  ) || null;
  const downloadFilename = buildDownloadFilename({
    title: selected?.movie_name || 'Reelbox Movie',
    seasonNumber: downloadSeason?.season,
    episodeNumber: downloadEpisode?.episode,
  });
  // All downloads use the canonical attachment endpoint with the same sanitized
  // filename as the browser's same-page download attribute.
  const downloadTargetUrl = getArchiveDownloadProxyUrl(downloadUrl, downloadFilename);
  useEffect(() => {
    setDownloadState('idle');
  }, [downloadTargetUrl]);
  const startVideoDownload = event => {
    event.preventDefault();
    event.stopPropagation();
    if (!downloadTargetUrl || downloadState === 'downloading') return;
    try {
      const anchor = document.createElement('a');
      anchor.href = downloadTargetUrl;
      anchor.download = downloadFilename;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setDownloadState('downloading');
      const downloadHost = (() => { try { return new URL(downloadTargetUrl).hostname; } catch { return ''; } })();
      if (downloadHost !== new URL(ARCHIVE_STREAM_PROXY).hostname) {
        // The quota circuit intentionally routes downloads straight to Archive;
        // do not issue a Worker verification request while the circuit is open.
        setDownloadState('started');
        return;
      }

      // Probe headers in parallel only to surface a retry/copy fallback. The
      // download itself is already triggered and never waits for this request.
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 12_000);
      fetch(downloadTargetUrl, {
        method: 'HEAD',
        mode: 'cors',
        cache: 'no-store',
        signal: controller.signal,
      }).then(response => {
        if (!response.ok || !response.headers.get('Content-Disposition')) {
          throw new Error('Download endpoint did not confirm an attachment response');
        }
        setDownloadState('started');
      }).catch(error => {
        console.warn('[ReelBox download endpoint check failed]', {
          name: error?.name || 'Error',
          message: error?.message || String(error),
        });
        setDownloadState('error');
      }).finally(() => window.clearTimeout(timeoutId));
    } catch (error) {
      console.warn('[ReelBox download start failed]', {
        name: error?.name || 'Error',
        message: error?.message || String(error),
      });
      setDownloadState('error');
    }
  };
  const copyDownloadLink = async () => {
    try {
      await navigator.clipboard.writeText(downloadTargetUrl);
      setDownloadState('copied');
    } catch {
      setDownloadState('error');
    }
  };
  const watchProgressId = createWatchProgressId({
    movieId: selected?.id,
    movieTitle: selected?.movie_name,
    source: selectedVideoLink,
    fileName: activeVideoSource?.fileName,
    episodeIndex: selectedEpisodeIndex,
  });
  activeWatchContextRef.current = { progressId: watchProgressId };
  const progressChecked = resumeOffer.checked && resumeOffer.progressId === watchProgressId;
  const savedProgress = progressChecked ? resumeOffer.record : null;
  const showResumePrompt = Boolean(
    activeVideoSource && savedProgress?.position > 0 && playback.resumeAt <= 0
  );
  const showProgressLookup = Boolean(activeVideoSource && !progressChecked);
  const seasons = Array.isArray(archiveMedia?.seasons) ? archiveMedia.seasons : [];
  const activeSeason = seasons.find(item => String(item.season) === archiveMedia.selectedSeason) || null;
  const selectedPoster = getOptimizedPosterUrl(selected?.poster, { compact: compactPosters }) || selected?.poster || undefined;

  const persistWatchProgress = useCallback((video, force = false) => {
    const progressId = activeWatchContextRef.current.progressId;
    if (!video || !progressId || !Number.isFinite(video.currentTime) || !Number.isFinite(video.duration) || video.duration <= 0) return false;
    const now = Date.now();
    const last = lastProgressWriteRef.current;
    if (!force && last.progressId === progressId && now - last.at < 5_000) return false;
    lastProgressWriteRef.current = { progressId, at: now };
    return saveWatchProgress(progressId, video.currentTime, video.duration, now);
  }, []);

  const continueWatching = () => {
    if (!savedProgress) return;
    lastProgressWriteRef.current = { progressId: watchProgressId, at: 0 };
    setPlayback(current => ({ ...current, resumeAt: savedProgress.position }));
    setResumeOffer({ progressId: watchProgressId, record: null, checked: true });
  };

  const startFromBeginning = () => {
    clearWatchProgress(watchProgressId);
    lastProgressWriteRef.current = { progressId: watchProgressId, at: 0 };
    setPlayback(current => ({ ...current, resumeAt: 0 }));
    setResumeOffer({ progressId: watchProgressId, record: null, checked: true });
  };

  const closePlayer = () => {
    persistWatchProgress(videoRef.current, true);
    onClose();
  };
  const closePlayerRef = useRef(closePlayer);
  closePlayerRef.current = closePlayer;

  const scheduleCurrentStallRecovery = video => scheduleStallRecovery(video, activeVideoSource?.url);
  useEffect(() => {
    setResumeOffer({
      progressId: watchProgressId,
      record: readWatchProgress(watchProgressId),
      checked: true,
    });
    lastProgressWriteRef.current = { progressId: watchProgressId, at: 0 };
  }, [watchProgressId]);

  useEffect(() => {
    const saveCurrent = () => persistWatchProgress(videoRef.current, true);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') saveCurrent();
    };
    window.addEventListener('reelbox:save-watch-progress', saveCurrent);
    window.addEventListener('pagehide', saveCurrent);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      saveCurrent();
      window.removeEventListener('reelbox:save-watch-progress', saveCurrent);
      window.removeEventListener('pagehide', saveCurrent);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [persistWatchProgress]);

  useEffect(() => {
    clearRecoveryTimers();
    if (showResumePrompt || showProgressLookup || !activeVideoSource) return undefined;
    const sourceUrl = activeVideoSource.url;
    const connection = typeof navigator !== 'undefined' ? navigator.connection : null;
    const { startup } = getAdaptivePlaybackRecoveryDelays(connection);
    // Large front-loaded MP4 indexes can take over a minute on throttled Archive
    // storage nodes. Do not abandon a healthy source before its metadata can arrive.
    const startupDelay = Math.max(startup, LARGE_MP4_STARTUP_BUDGET_MS);
    startupRecoveryTimerRef.current = window.setTimeout(() => {
      const video = videoRef.current;
      if (video && video.readyState >= 2) return;
      advanceStreamSource(sourceUrl);
    }, startupDelay);
    return clearRecoveryTimers;
  }, [activeVideoSource?.url, advanceStreamSource, clearRecoveryTimers, showProgressLookup, showResumePrompt]);

  useEffect(() => {
    const modal = document.querySelector('.player-modal');
    if (!modal) return undefined;
    const root = document.documentElement;
    const previousFocus = document.activeElement;
    root.classList.add('reelbox-player-open');
    const focusableSelector = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])';
    const getFocusable = () => Array.from(modal.querySelectorAll(focusableSelector))
      .filter(element => element.getClientRects().length > 0);
    const closeButton = modal.querySelector('.player-modal-top .close');
    closeButton?.focus({ preventScroll: true });
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closePlayerRef.current();
        return;
      }
      if (event.key === 'Tab') {
        const items = getFocusable();
        if (!items.length) { event.preventDefault(); modal.focus(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
          event.preventDefault(); first.focus();
        }
      }
      if (event.target.matches?.('.episode-tab') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        const tabs = Array.from(modal.querySelectorAll('.episode-tab'));
        const current = tabs.indexOf(event.target);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        event.preventDefault();
        tabs[next]?.focus();
        tabs[next]?.click();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      root.classList.remove('reelbox-player-open');
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [selected?.id, selected?.movie_link]);

  return <section className="player-modal" role="dialog" aria-modal="true" aria-label={selected.movie_name} onClick={event => event.stopPropagation()}>
    <div className="player-modal-top player-modal-top-clean">
      <span className="player-modal-kicker">NOW PLAYING</span>
      <button className="close" onClick={closePlayer} aria-label="Close player">×</button>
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
    <div className="video-frame" style={{ position: 'relative' }}>
      {playback.status === 'idle' || playback.status === 'resolving'
        ? <div className="player-loading" role="status" aria-label="Loading video"><span className="player-snake-loader" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <i key={index} />)}</span></div>
        : activeVideoSource
          ? showProgressLookup
              ? <div className="player-loading" role="status" aria-label="Loading saved playback position"><span className="player-snake-loader" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <i key={index} />)}</span></div>
              : showResumePrompt
                ? <div className="watch-resume-prompt" role="group" aria-label="Resume playback">
                    <div className="watch-resume-card">
                      <p className="watch-resume-eyebrow">WELCOME BACK</p>
                      <h2>Continue watching?</h2>
                      <p className="watch-resume-copy">Your last position was <strong>{formatWatchTime(savedProgress.position)}</strong>.</p>
                      <button className="watch-resume-continue" type="button" onClick={continueWatching}>CONTINUE WATCHING</button>
                      <button className="watch-resume-restart" type="button" onClick={startFromBeginning}>START FROM BEGINNING</button>
                    </div>
                  </div>
                : <><video key={'html5:' + activeVideoSource.url} ref={videoRef} src={activeVideoSource.url}
                       controls autoPlay playsInline
                       preload={typeof navigator !== 'undefined' && (
                         navigator.connection?.saveData ||
                         /^(slow-2g|2g|3g)$/.test(navigator.connection?.effectiveType || '')
                       ) ? 'metadata' : 'auto'}
                       poster={selectedPoster}
                       onLoadedMetadata={event => {
                         if (playback.resumeAt > 0) {
                           event.currentTarget.currentTime = getFailoverResumeTime(playback.resumeAt, event.currentTarget.duration);
                           setPlayback(current => ({ ...current, resumeAt: 0 }));
                         }
                       }}
                       onTimeUpdate={event => {
                         if (event.currentTarget.currentTime > 0) setHasPlayedFrame(true);
                         persistWatchProgress(event.currentTarget);
                       }}
                       onPause={event => {
                         // A user pause is not a buffering event.
                         setIsBuffering(false);
                         persistWatchProgress(event.currentTarget, true);
                       }}
                       onSeeking={event => {
                         const video = event.currentTarget;
                         if (!video.paused && hasPlayedFrame) setIsBuffering(true);
                       }}
                       onSeeked={event => { setIsBuffering(false); persistWatchProgress(event.currentTarget, true); }}
                       onEnded={() => { setIsBuffering(false); clearWatchProgress(watchProgressId); }}
                       onLoadStart={() => setPlayerStatus('loading')}
                       onLoadedData={() => { setHasPlayedFrame(true); setIsBuffering(false); clearRecoveryTimers(); setPlayerStatus('ready'); setMediaErrorDetails(''); onPlaybackReady?.(); }}
                       onCanPlay={() => { if (activeVideoSource?.server === 'CLOUDFLARE-WORKER') recordArchiveWorkerSuccess(); setIsBuffering(false); clearRecoveryTimers(); setPlayerStatus('ready'); }}
                       onCanPlayThrough={() => { setIsBuffering(false); clearRecoveryTimers(); setPlayerStatus('ready'); }}
                       onPlaying={() => { setHasPlayedFrame(true); setIsBuffering(false); clearRecoveryTimers(); setPlayerStatus('ready'); setMediaErrorDetails(''); }}
                       onWaiting={event => {
                         const video = event.currentTarget;
                         if (!video.paused && video.readyState < 3 && hasPlayedFrame) setIsBuffering(true);
                         scheduleCurrentStallRecovery(video);
                       }}
                       onStalled={event => {
                         const video = event.currentTarget;
                         if (!video.paused && video.readyState < 3 && hasPlayedFrame) setIsBuffering(true);
                         scheduleCurrentStallRecovery(video);
                       }}
                       onError={() => { setIsBuffering(false); advanceStreamSource(activeVideoSource.url); }} />
                  {(!hasPlayedFrame && playerStatus === 'loading' || hasPlayedFrame && isBuffering) && <div className="player-stream-overlay" role="status" aria-label={hasPlayedFrame ? 'Buffering video' : 'Loading video'} style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'flex', alignItems: 'center', justifyContent: 'center', background: hasPlayedFrame ? 'transparent' : 'rgba(0,0,0,0.78)', pointerEvents: 'none' }}>
                     {!hasPlayedFrame
                       ? <span className="player-snake-loader" aria-label="Loading video" role="img">{Array.from({ length: 8 }, (_, index) => <i key={index} />)}</span>
                       : <span aria-hidden="true" style={{ width: '36px', height: '36px', display: 'grid', placeItems: 'center', borderRadius: '9999px', background: 'rgba(0,0,0,0.20)', pointerEvents: 'none' }}>
                           <svg viewBox="0 0 40 40" width="24" height="24" fill="none" style={{ display: 'block' }}>
                             <circle cx="20" cy="20" r="14" stroke="rgba(255,255,255,0.25)" strokeWidth="2" />
                             <path d="M20 6a14 14 0 0 1 14 14" stroke="#fff" strokeWidth="2" strokeLinecap="round">
                               <animateTransform attributeName="transform" type="rotate" from="0 20 20" to="360 20 20" dur="0.8s" repeatCount="indefinite" />
                             </path>
                           </svg>
                         </span>}
                   </div>}
                   {playerStatus === 'error' && <div className="player-stream-overlay" role="alert" aria-live="polite" style={{ position: 'absolute', inset: 0, zIndex: 3, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px', padding: '24px', textAlign: 'center', color: '#fff', background: 'rgba(0,0,0,0.78)' }}>
                    <strong>We couldn’t load this video right now</strong><small>Please try again or switch to another link.</small>
                    <div className="player-error-actions">
                      <button type="button" className="player-retry-button" onClick={retryPlayback}>TRY AGAIN</button>
                      <a className="player-archive-link" href={selectedVideoLink} target="_blank" rel="noreferrer">OPEN ON ARCHIVE</a>
                    </div>
                    {new URLSearchParams(window.location.search).get('debug') === '1' && mediaErrorDetails && <details className="player-debug-details"><summary>Playback diagnostics</summary><pre>{mediaErrorDetails}</pre></details>}
                  </div>}
                </>
                  : <div className="player-unavailable player-error-state" role="alert"><span className="player-error-mark" aria-hidden="true">!</span><strong>We couldn’t load this video right now</strong><p>Please try again or switch to another link.</p><div className="player-error-actions">{lastPlayableSourcesRef.current.sources.length > 0 && <button type="button" className="player-retry-button" onClick={retryPlayback}>TRY AGAIN</button>}<a className="player-archive-link" href={selectedVideoLink} target="_blank" rel="noreferrer">OPEN ON ARCHIVE</a></div>{new URLSearchParams(window.location.search).get('debug') === '1' && mediaErrorDetails && <details className="player-debug-details"><summary>Playback diagnostics</summary><pre>{mediaErrorDetails}</pre></details>}</div>}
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
    <div className="player-info">
      <div className="download-prompt">
        <span className="download-eyebrow">NOW PLAYING</span>
        <strong className="download-title">{selected.movie_name}</strong>
        <span className="download-caption">Download Hindi+English Dual Audio Movie <a href={downloadTargetUrl || '#'} onClick={startVideoDownload} aria-label="Download Hindi and English dual audio movie">Click here</a></span>
      </div>
      <div className="download-action">
        <button className="download-button" type="button" disabled={!downloadTargetUrl || downloadState === 'downloading'} aria-label={'Download ' + selected.movie_name} onClick={startVideoDownload}>
          <svg className="download-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.75v10.5m0 0 4-4m-4 4-4-4M4.75 16.25v2A2 2 0 0 0 6.75 20.25h10.5a2 2 0 0 0 2-2v-2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
          <span>{downloadState === 'downloading' ? 'DOWNLOADING...' : downloadState === 'started' ? 'DOWNLOAD STARTED' : 'DOWNLOAD VIDEO'}</span>
          <span className="download-format">MP4</span>
        </button>
        {!downloadTargetUrl && <span className="download-error" role="status">Download link is not available for this item.</span>}
        {downloadState === 'error' && <div className="download-error" role="alert">Download connection failed. <button type="button" onClick={startVideoDownload}>RETRY</button> <button type="button" onClick={copyDownloadLink}>COPY LINK</button></div>}
        {downloadState === 'copied' && <span className="download-success" role="status">Download link copied. Open it in your browser to retry.</span>}
      </div>
    </div>
    <div id="adsterra-banner-modal-anchor" className="ad-banner-anchor" />
  </section>;
}

function AdsterraGlobalScripts() {
  useEffect(() => {
    // These network scripts are document-lifetime singletons. Never tie their
    // lifetime to browse filters, modal state, or a React child mount.
    if (window.__REELBOX_ADS_RUNTIME_STARTED__) return;
    window.__REELBOX_ADS_RUNTIME_STARTED__ = true;

    const debug = new URLSearchParams(window.location.search).get('debug') === '1';
    const log = (message, details) => {
      if (debug) console.info('[ReelBox ads]', message, details || '');
    };
    const socialUrl = import.meta.env.VITE_ADSTERRA_SOCIAL_BAR_SCRIPT_URL || 'https://bancadeltempoidea.org/14/10fad009d58c7ec558e405db6bf3466a';
    const popunderUrl = import.meta.env.VITE_ADSTERRA_POPUNDER_SCRIPT_URL || 'https://aarems.org/1/88e66ab7b14641fe6a744cb797541fb9';
    const cooldownMs = 600000;
    const storageKey = 'reelbox_popunder_last_ts';

    const readLastTriggered = () => {
      try {
        const value = Number(window.localStorage.getItem(storageKey));
        if (Number.isFinite(value) && value > 0) return value;
      } catch { /* Fall through to session storage. */ }
      try {
        const value = Number(window.sessionStorage.getItem(storageKey));
        if (Number.isFinite(value) && value > 0) return value;
      } catch { /* Private mode may block both storage APIs. */ }
      return Number(window.__REELBOX_POPUNDER_LAST_TS__) || 0;
    };
    const writeLastTriggered = timestamp => {
      window.__REELBOX_POPUNDER_LAST_TS__ = timestamp;
      try {
        window.localStorage.setItem(storageKey, String(timestamp));
      } catch {
        try {
          window.sessionStorage.setItem(storageKey, String(timestamp));
        } catch { /* In-memory fallback is intentionally page-scoped. */ }
      }
    };

    const markSocialSurfaces = () => {
      const socialSelector = 'iframe[src*="bancadeltempoidea.org"], a[href*="bancadeltempoidea.org"]';
      Array.from(document.body.children).forEach(element => {
        const socialNodes = [
          ...(element.matches?.(socialSelector) ? [element] : []),
          ...Array.from(element.querySelectorAll?.(socialSelector) || []),
        ];
        socialNodes.forEach(node => {
          let surface = node;
          while (surface && surface !== document.body) {
            surface.setAttribute('data-reelbox-social-surface', 'true');
            surface = surface.parentElement;
          }
        });
      });
    };

    if (socialUrl && !document.querySelector('script[data-reelbox-adsterra="social-bar"]')) {
      const script = document.createElement('script');
      script.src = socialUrl;
      script.async = true;
      script.setAttribute('data-cfasync', 'false');
      script.dataset.reelboxAdsterra = 'social-bar';
      script.onload = () => log('social-bar script loaded');
      script.onerror = () => log('social-bar script failed (provider/network/CSP)', {
        host: (() => { try { return new URL(socialUrl).hostname; } catch { return 'unknown'; } })(),
      });
      document.body.appendChild(script);
      log('social-bar singleton mounted');
    } else if (!socialUrl) {
      log('social-bar skipped: script URL is not configured');
    }
    if (document.querySelector('script[data-reelbox-adsterra="social-bar"]')) {
      window.__REELBOX_SOCIAL_BAR_LOADED__ = true;
    } else {
      window.__REELBOX_SOCIAL_BAR_LOADED__ = false;
    }

    // Adsterra's Popunder tag is installed once in <head>, per its publisher
    // instructions. The capture-phase gate below permits only intentional browse
    // actions and blocks every other window.open call while the provider is active.
    if (popunderUrl && !document.querySelector('script[data-reelbox-adsterra="popunder"]')) {
      const script = document.createElement('script');
      script.src = popunderUrl;
      script.async = true;
      script.setAttribute('data-cfasync', 'false');
      script.dataset.reelboxAdsterra = 'popunder';
      script.onload = () => {
        window.__REELBOX_POPUNDER_SCRIPT_READY__ = true;
        log('popunder singleton loaded');
      };
      script.onerror = () => {
        window.__REELBOX_POPUNDER_SCRIPT_READY__ = false;
        window.__REELBOX_POPUNDER_SCRIPT_ACTIVE__ = false;
        log('popunder script failed (provider/network/CSP)', {
          host: (() => { try { return new URL(popunderUrl).hostname; } catch { return 'unknown'; } })(),
        });
      };
      window.__REELBOX_POPUNDER_SCRIPT_ACTIVE__ = true;
      document.head.appendChild(script);
      log('popunder singleton mounted');
    } else if (!popunderUrl) {
      log('popunder skipped: script URL is not configured');
    }

    const originalOpen = window.open;
    if (!window.__REELBOX_POPUNDER_OPEN_GUARD__) {
      window.open = function guardedPopunderOpen(...args) {
        if (window.__REELBOX_POPUNDER_SCRIPT_ACTIVE__ &&
            window.__REELBOX_POPUNDER_GESTURE_ALLOWED__ !== true) {
          log('popunder blocked outside eligible browse click');
          return null;
        }
        return originalOpen.apply(window, args);
      };
      window.__REELBOX_POPUNDER_OPEN_GUARD__ = true;
    }

    const markPopunderGesture = event => {
      const target = event.target instanceof Element ? event.target : null;
      const allowed = Boolean(target?.closest(
        '.view-all-button, .category-back-button, .pagination button, .category-filter, .category-chip, [data-reelbox-ad-trigger]'
      ));
      const critical = Boolean(target?.closest(
        '.player-modal, .modal-backdrop, video, .shelf-movie-card, .movie-card, .download-button, .close, .episode-tab, .player-info'
      ));
      if (!allowed || critical || window.__REELBOX_POPUNDER_SCRIPT_READY__ !== true) {
        window.__REELBOX_POPUNDER_GESTURE_ALLOWED__ = false;
        return;
      }

      const now = Date.now();
      const lastTs = readLastTriggered();
      const elapsed = now - lastTs;
      if (lastTs > 0 && elapsed >= 0 && elapsed < cooldownMs) {
        window.__REELBOX_POPUNDER_GESTURE_ALLOWED__ = false;
        log('popunder skipped: 10-minute cooldown', {
          remainingSeconds: Math.ceil((cooldownMs - elapsed) / 1000),
        });
        return;
      }

      writeLastTriggered(now);
      window.__REELBOX_POPUNDER_GESTURE_ALLOWED__ = true;
      window.setTimeout(() => {
        window.__REELBOX_POPUNDER_GESTURE_ALLOWED__ = false;
      }, 0);
      log('popunder eligible browse gesture', { cooldownMs, lastTs: now });
    };
    window.addEventListener('click', markPopunderGesture, true);

    markSocialSurfaces();
    const socialObserver = new MutationObserver(markSocialSurfaces);
    socialObserver.observe(document.body, { childList: true, subtree: true });
    log('ad runtime initialized');
  }, []);

  const tryPopunder = useCallback(reason => {
    const allowedTriggers = new Set(['category-filter', 'view-all', 'pagination']);
    const debug = new URLSearchParams(window.location.search).get('debug') === '1';
    if (!allowedTriggers.has(reason) ||
        window.__REELBOX_POPUNDER_GESTURE_ALLOWED__ !== true) {
      if (debug) console.info('[ReelBox ads] popunder skipped: ineligible action', { reason });
      return;
    }
    if (debug) console.info('[ReelBox ads] popunder trigger accepted', { reason });
  }, []);

  useEffect(() => {
    window.__REELBOX_AD_INTENT__ = tryPopunder;
    return () => {
      if (window.__REELBOX_AD_INTENT__ === tryPopunder) delete window.__REELBOX_AD_INTENT__;
    };
  }, [tryPopunder]);
  return null;
}
function MovieBrowser() {
  const [initialCatalog] = useState(() => readHomeCatalogSnapshot());
  const compactPosters = typeof window !== 'undefined' && (
    window.innerWidth <= 620 ||
    window.navigator?.connection?.saveData === true ||
    /(?:slow-2g|2g|3g)/.test(window.navigator?.connection?.effectiveType || '')
  );
  const eagerPosterCount = typeof window !== 'undefined' && window.innerWidth <= 620 ? 1 : 2;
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
  const playbackReadyRef = useRef(false);
  const [archiveMedia, setArchiveMedia] = useState({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
  const [loading, setLoading] = useState(() => !initialCatalog);
  const hasCatalogRef = useRef(Boolean(initialCatalog?.shelves.length));
  const [error, setError] = useState('');
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [installPrompt, setInstallPrompt] = useState(null);
  const [showInstallNotice, setShowInstallNotice] = useState(false);
  const [installHelp, setInstallHelp] = useState(false);

  function saveCurrentPlayerPosition() {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('reelbox:save-watch-progress'));
  }

  function closeSelectedMovie() {
    saveCurrentPlayerPosition();
    setSelected(null);
  }

  function selectMovie(candidate) {
    const movie = normalizeSelectedMovie(candidate);
    if (!movie) return;
    setSelectedEpisodeIndex(0);
    playbackReadyRef.current = false;
    setArchiveMedia({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
    setPlayback({ status: 'resolving', sources: [], index: 0 });
    setSelected(movie);
  }

  function selectMovieEpisode(index) {
    saveCurrentPlayerPosition();
    const links = normalizeMovieLinks(selected?.movie_links, selected?.movie_link);
    if (!Number.isInteger(index) || index < 0 || index >= links.length || index === selectedEpisodeIndex) return;
    setSelectedEpisodeIndex(index);
    playbackReadyRef.current = false;
    setArchiveMedia({ identifier: null, metadata: null, seasons: [], selectedSeason: '', selectedEpisodeKey: '' });
    setPlayback({ status: 'resolving', sources: [], index: 0 });
  }

  const pageSize = 18;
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
    const preferEdge = prefersEdgeStreamProxy();
    const fastSources = addArchiveStreamProxyFallbacks(
      buildArchivePlaybackSources(archiveMedia.metadata, archiveMedia.identifier, episode.file)
    );
    const lowFile = getLowBandwidthArchiveVideoCandidate(archiveMedia.metadata?.files, episode.file);
    const lowSources = lowFile
      ? addArchiveStreamProxyFallbacks(buildArchivePlaybackSources(archiveMedia.metadata, archiveMedia.identifier, lowFile.name))
      : [];
    const preferLow = preferEdge && lowSources.length > 0;
    playbackReadyRef.current = false;
    setPlayback({
      status: 'ready',
      sources: (preferLow ? [...lowSources, ...fastSources] : [...fastSources, ...lowSources]).slice(0, 10),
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
    const refreshAll = () => setCatalogRefresh(value => value + 1);
    const onStorage = event => {
      if (event.key === MOVIE_CHANGE_KEY) refreshAll();
    };
    let channel = null;
    try { if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel('reelbox-movies'); }
    catch { /* BroadcastChannel can be unavailable in restricted browser contexts. */ }
    if (channel) channel.onmessage = event => {
      if (event.data?.type === 'changed') refreshAll();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      channel?.close();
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
            writeLocalStorage('reelbox-home-shelves-v1', JSON.stringify(homeCatalog));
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
      if (!pending || (!movies.length && !homeShelves.length)) return;
      const visibleMovies = [...movies, ...homeShelves.flatMap(shelf => shelf.movies)];
      const movie = visibleMovies.find(item => String(item.id) === String(pending.id) || item.movie_link === pending.movie_link) ||
        normalizeCatalogData({ movies: [pending] }).movies[0];
      if (!movie) return;
      window.__REELBOX_PENDING_MOVIE__ = null;
      selectMovie(movie);
    };
    openPendingMovie();
    window.addEventListener('reelbox:boot-movie-selected', openPendingMovie);
    return () => window.removeEventListener('reelbox:boot-movie-selected', openPendingMovie);
  }, [movies, homeShelves]);

  useEffect(() => {
    let deferred = null;
    let active = true;
    const isStandalone = () => {
      try {
        return Boolean(window.matchMedia?.('(display-mode: standalone)').matches || window.navigator?.standalone === true);
      } catch {
        return window.navigator?.standalone === true;
      }
    };
    const checkInstallState = async (forcePrompt = false) => {
      try {
        if (!active || isStandalone()) { setShowInstallNotice(false); return; }
        const canCheckInstalled = typeof window.navigator?.getInstalledRelatedApps === 'function';
        const wasInstalled = readLocalStorage('reelbox-pwa-installed') === '1';
        if (!canCheckInstalled && wasInstalled) { setShowInstallNotice(false); return; }
        let installed = false;
        if (canCheckInstalled) {
          try { installed = (await window.navigator.getInstalledRelatedApps()).some(app => app.platform === 'webapp'); }
          catch { /* Browser does not expose install-state checks. */ }
        }
        if (!active) return;
        if (installed) {
          writeLocalStorage('reelbox-pwa-installed', '1');
          writeLocalStorage('reelbox-install-last-check', Date.now());
          setShowInstallNotice(false);
          return;
        }
        const lastCheck = Number(readLocalStorage('reelbox-install-last-check') || 0);
        const dismissedUntil = Number(readLocalStorage('reelbox-install-dismissed-until') || 0);
        if (forcePrompt || !lastCheck || Date.now() - lastCheck >= INSTALL_CHECK_INTERVAL) {
          writeLocalStorage('reelbox-install-last-check', Date.now());
          removeLocalStorage('reelbox-pwa-installed');
          if (Date.now() >= dismissedUntil && (deferred || wasInstalled)) setShowInstallNotice(true);
        }
      } catch {
        // Install-state detection is optional and must never crash the movie browser.
        if (active) setShowInstallNotice(false);
      }
    };
    const onBeforeInstall = event => {
      event.preventDefault();
      deferred = event;
      setInstallPrompt(event);
      checkInstallState(true);
    };
    const onInstalled = () => {
      deferred = null;
      setInstallPrompt(null);
      setShowInstallNotice(false);
      setInstallHelp(false);
      writeLocalStorage('reelbox-pwa-installed', '1');
      writeLocalStorage('reelbox-install-last-check', Date.now());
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
    } catch { /* Service workers are optional; they must not prevent the catalogue from rendering. */ }
    checkInstallState();
    const intervalId = window.setInterval(checkInstallState, INSTALL_CHECK_INTERVAL);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  async function installReelbox() {
    if (!installPrompt) { setInstallHelp(true); return; }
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
    window.__REELBOX_AD_INTENT__?.('category-filter');
    setPage(0);
    setCategory(nextCategory);
  }

  const showHomeShelves = !category && !debouncedQuery && page === 0 && homeShelves.length > 0;

  function openCategory(categoryName) {
    window.__REELBOX_AD_INTENT__?.('view-all');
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
    const videoLinks = normalizeMovieLinks(selected.movie_links, selected.movie_link);
    const selectedVideoLink = videoLinks[selectedEpisodeIndex]?.url || selected.movie_link;
    resolveArchivePlaybackSources(selectedVideoLink, controller.signal)
      .then(media => {
        if (!active) return;
        media.sources
          .filter(source => source?.server === 'D1' || source?.server === 'D2' || source?.server === 'ARCHIVE')
          .forEach(source => preconnectArchiveMedia(source.url));
        const episode = media.selectedEpisode;
        setArchiveMedia({
          identifier: media.identifier,
          metadata: media.metadata,
          seasons: media.seasons,
          selectedSeason: episode ? String(episode.season) : '',
          selectedEpisodeKey: episode ? String(episode.season) + ':' + episode.episode : '',
        });
        setPlayback(media.sources.length
          ? { status: 'ready', sources: media.sources, index: 0 }
          : { status: 'fallback', sources: [], index: 0 });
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
            const preferLow = prefersEdgeStreamProxy();
            const datanodeSources = buildArchivePlaybackSources(metadata, media.identifier, fileName);
            datanodeSources.forEach(source => preconnectArchiveMedia(source.url));
            const rankedDatanodeSources = await rankArchiveDatanodeSources(datanodeSources);
            if (!active) return;
            const alternatives = addArchiveStreamProxyFallbacks(rankedDatanodeSources);
            const lowBandwidthFile = getLowBandwidthArchiveVideoCandidate(metadata.files, fileName);
            const lowBandwidthAlternatives = lowBandwidthFile
              ? addArchiveStreamProxyFallbacks(buildArchivePlaybackSources(metadata, media.identifier, lowBandwidthFile.name))
              : [];
            // A direct MP4 begins before this metadata request completes. On 2G/3G or
            // Save-Data, prefer the 512kb derivative only while no frame has rendered.
            // Otherwise, keep the current URL first and append CDN/edge fallbacks.
            setPlayback(current => {
              const retained = current.sources.slice(0, current.index + 1);
              const currentFileName = current.sources?.[current.index]?.fileName;
              const beforeFirstFrame = !playbackReadyRef.current && currentFileName === fileName;
              const lowFirst = preferLow && lowBandwidthAlternatives.length > 0 && beforeFirstFrame;
              // Metadata reveals Archive's actual ia*.us.archive.org storage nodes.
              // Before the first frame, move those Worker/direct datanode routes ahead
              // of archive.org/download, which can return 403 for the same media file.
              // Once playback has rendered, retain the active source first to avoid
              // interrupting a healthy stream; recovery can still advance through nodes.
              const ordered = lowFirst
                ? [...lowBandwidthAlternatives, ...alternatives, ...retained]
                : beforeFirstFrame
                  ? [...alternatives, ...retained, ...lowBandwidthAlternatives]
                  : [...retained, ...alternatives, ...lowBandwidthAlternatives];
              const unique = [];
              const seen = new Set();
              for (const option of ordered) {
                if (option?.url && !seen.has(option.url)) {
                  seen.add(option.url);
                  unique.push(option);
                }
              }
              return {
                ...current,
                status: 'ready',
                sources: unique.slice(0, 10),
                index: lowFirst || beforeFirstFrame ? 0 : (retained.length ? current.index : 0),
              };
            });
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
    const suppressedAds = new Map();
    document.body.style.overflow = 'hidden';
    document.documentElement.classList.add('reelbox-player-open');
    const suppressFloatingAds = () => {
      document.body.querySelectorAll('*').forEach(element => {
        if (element.closest('#root') || element.closest('.modal-backdrop') || element.tagName === 'SCRIPT' ||
            element.matches('iframe[src*="bancadeltempoidea.org"], a[href*="bancadeltempoidea.org"]') ||
            element.querySelector('iframe[src*="bancadeltempoidea.org"], a[href*="bancadeltempoidea.org"]')) return;
        if (suppressedAds.has(element)) return;
        const position = window.getComputedStyle(element).position;
        if (position !== 'fixed' && position !== 'sticky') return;
        suppressedAds.set(element, {
          display: element.style.getPropertyValue('display'),
          priority: element.style.getPropertyPriority('display'),
        });
        element.style.setProperty('display', 'none', 'important');
      });
    };
    suppressFloatingAds();
    const adObserver = new MutationObserver(suppressFloatingAds);
    adObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    return () => {
      adObserver.disconnect();
      suppressedAds.forEach((previous, element) => {
        if (previous.display) element.style.setProperty('display', previous.display, previous.priority);
        else element.style.removeProperty('display');
      });
      document.body.style.overflow = previousOverflow;
      document.documentElement.classList.remove('reelbox-player-open');
    };
  }, [selected]);

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') closeSelectedMovie(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return <main className="shell">
    <AdsterraGlobalScripts />
    <AdBanner inModal={Boolean(selected)} />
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
            {homeShelves.map((shelf, shelfIndex) => <React.Fragment key={shelf.category.toLocaleLowerCase('en')}>
              <CategoryShelf
                shelf={shelf}
                shelfIndex={shelfIndex}
                eagerPosterCount={eagerPosterCount}
                compactPosters={compactPosters}
                onMovieClick={selectMovie}
                onViewAll={openCategory}
              />

            </React.Fragment>)}
          </div>
        : loading ? <div className="grid">{Array.from({length:12},(_,i)=><div className="skeleton-card" key={i}/>)}</div>
        : movies.length ? <div className="grid">{movies.map((movie,index)=><button className="movie-card" key={movie.id} onClick={()=>selectMovie(movie)} onKeyDown={event => { if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return; const cards = Array.from(event.currentTarget.parentElement?.querySelectorAll(".movie-card") || []); const columns = Math.max(1, Math.floor(event.currentTarget.parentElement?.clientWidth / (event.currentTarget.offsetWidth + 16))); const index = cards.indexOf(event.currentTarget); const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" ? -columns : columns; const next = cards[index + delta]; if (next) { event.preventDefault(); next.focus(); } }}>
          <span className="poster-wrap"><img src={getOptimizedPosterUrl(movie.poster, { compact: compactPosters }) || imageFallback} alt="" width="480" height="720" loading={index < eagerPosterCount ? 'eager' : 'lazy'} fetchPriority={index < 2 ? 'high' : 'auto'} decoding="async" onError={e=>{e.currentTarget.src=imageFallback}}/><span className="play-badge">▶</span></span>
          <span className="movie-meta"><strong>{movie.movie_name}</strong><small>{movie.category || 'UNCATEGORIZED'}</small></span>
        </button>)}</div>
        : !error && <div className="empty"><span>✳</span><h3>No films found</h3><p>Try another title or category.</p></div>}
      {!showHomeShelves && <div className="pagination"><button disabled={page===0 || loading} onClick={()=>{window.__REELBOX_AD_INTENT__?.('pagination');setPage(p=>Math.max(0,p-1));}}>← Previous</button><span>PAGE {page+1} OF {Math.max(1,Math.ceil(total/pageSize))}</span><button disabled={loading || (page+1)*pageSize>=total} onClick={()=>{window.__REELBOX_AD_INTENT__?.('pagination');setPage(p=>p+1);}}>Next →</button></div>}
    </section>
    <div id="adsterra-banner-browse-anchor" className="ad-banner-anchor" />
    <footer className="site-footer"><span>© {new Date().getFullYear()} REELBOX</span><span>Films worth finding.</span></footer>
    {showInstallNotice && <aside className="install-prompt" role="region" aria-label="Install Reelbox">
      <button className="install-dismiss" type="button" onClick={dismissInstallNotice} aria-label="Dismiss install prompt">×</button>
      <span className="install-mark">R</span>
      <div className="install-copy"><strong>Install Reelbox</strong><span>Add Reelbox to your desktop or home screen for one-tap access.</span></div>
      <button className="install-action" type="button" onClick={installReelbox}>INSTALL APP</button>
    </aside>}
    {installHelp && <div className="install-help-backdrop" role="presentation" onClick={() => setInstallHelp(false)}>
      <section className="install-help" role="dialog" aria-modal="true" aria-label="Install Reelbox instructions" onClick={e => e.stopPropagation()}>
        <button className="install-dismiss" type="button" onClick={() => setInstallHelp(false)} aria-label="Close">×</button>
        <p className="eyebrow">REELBOX APP</p><h2>Add Reelbox to your device</h2>
        <p>Open your browser menu and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>. Your browser will create the Reelbox shortcut.</p>
        <button className="install-action" type="button" onClick={() => setInstallHelp(false)}>GOT IT</button>
      </section>
    </div>}
    {selected && <div className="modal-backdrop" role="presentation" onClick={closeSelectedMovie}>
      <ErrorBoundary
        key={String(selected.id) + ':' + selected.movie_link}
        resetKey={String(selected.id) + ':' + selected.movie_link}
        fallback={<section className="player-modal player-render-fallback" role="alert" onClick={event => event.stopPropagation()}>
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
