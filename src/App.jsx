import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getArchiveStreamUrl, isFmp4FileName } from './services/archiveStream.js';
import { normalizeMovieCategories } from './services/movieCategories.js';
import { readCachedCatalogue, writeCachedCatalogue, readCachedCategories, writeCachedCategories } from './services/catalogueResilience.js';
import { normalizeEpisodeLinks, parseEpisodeLinksJson } from './services/episodeLinks.js';

const imageFallback = 'https://placehold.co/480x720/171717/f5f5f5?text=No+Poster';
const INSTALL_CHECK_INTERVAL = 24 * 60 * 60 * 1000;
const EMPTY_EPISODE_JSON = JSON.stringify([{ label: 'Episode 1', url: '' }], null, 2);

function getDownloadUrl(source, movieTitle, directArchive = false) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (host === 'archive.org' || host.endsWith('.archive.org')) {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'download' && parts[1]) {
        if (directArchive) {
          url.searchParams.set('download', '1');
          return url.toString();
        }
        const proxy = new URL('https://archive-movie-proxy.2aliishhfaq.workers.dev/');
        proxy.searchParams.set('url', url.toString());
        proxy.searchParams.set('download', '1');
        proxy.searchParams.set('filename', movieTitle || 'Reelbox Movie');
        return proxy.toString();
      }
      if (parts[0] === 'details' && parts[1]) return url.toString();
    }
    return url.toString();
  } catch { return source; }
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

async function fetchCategoryOptions(signal) {
  // The Worker checks the authoritative sync version, then serves the matching
  // long-lived edge entry. This avoids a Vercel/Redis round trip on routine page loads.
  try {
    const response = await fetch(CATALOG_EDGE_URL + '/catalog?categories=1', {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (response.ok) {
      const data = await response.json();
      const categories = normalizeMovieCategories(data.categories);
      writeCachedCategories(categories);
      return categories;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  // Direct API is a resilience fallback; Vercel's CDN shields Redis during Worker quota outages.
  try {
    const response = await fetch('/api/movies?categories=1&edgeCache=1', {
      headers: { Accept: 'application/json' },
      cache: 'default',
      signal,
    });
    if (response.ok) {
      const data = await response.json();
      const categories = normalizeMovieCategories(data.categories);
      writeCachedCategories(categories);
      return categories;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  return readCachedCategories();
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

function isHlsSource(source) {
  try { return /\.m3u8?$/i.test(new URL(source).pathname); }
  catch { return false; }
}

let hlsLibraryPromise;
function loadHlsJs() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsLibraryPromise) return hlsLibraryPromise;
  hlsLibraryPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.7.4/dist/hls.min.js';
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.onload = () => window.Hls ? resolve(window.Hls) : reject(new Error('HLS.js failed to initialize'));
    script.onerror = () => reject(new Error('Could not load HLS playback engine'));
    document.head.appendChild(script);
  });
  return hlsLibraryPromise;
}

function HlsVideoPlayer({ source, poster, onPlaybackError }) {
  const videoRef = useRef(null);
  const errorCallbackRef = useRef(onPlaybackError);
  const [directArchive, setDirectArchive] = useState(false);
  errorCallbackRef.current = onPlaybackError;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    let hls = null;
    let active = true;
    const workerUrl = CATALOG_EDGE_URL + '/hls?url=' + encodeURIComponent(source);
    const playbackUrl = directArchive ? source : workerUrl;
    const failed = () => {
      if (!active) return;
      if (!directArchive) {
        setDirectArchive(true);
        return;
      }
      errorCallbackRef.current?.();
    };

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playbackUrl;
      video.onerror = failed;
      video.load();
      video.play().catch(() => {});
    } else {
      loadHlsJs().then(Hls => {
        if (!active) return;
        if (!Hls.isSupported()) { failed(); return; }
        hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          capLevelToPlayerSize: true,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          backBufferLength: 30,
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data?.fatal) failed();
        });
        hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
        hls.loadSource(playbackUrl);
        hls.attachMedia(video);
      }).catch(() => { if (active) failed(); });
    }

    return () => {
      active = false;
      video.onerror = null;
      if (hls) hls.destroy();
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [source, directArchive]);

  return <video ref={videoRef} controls autoPlay playsInline preload="auto" poster={poster || undefined} />;
}

async function supportsArchiveByteRanges(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1048575' },
      cache: 'no-store',
      signal: controller.signal,
    });
    const contentRange = response.headers.get('Content-Range') || '';
    const [range, totalText] = contentRange.split('/');
    const end = Number(range?.slice('bytes 0-'.length));
    const total = Number(totalText);
    return response.status === 206 && range?.startsWith('bytes 0-') &&
      Number.isSafeInteger(end) && end >= 0 && Number.isSafeInteger(total) && total > end;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    try { await response?.body?.cancel(); } catch { /* The probe body is intentionally discarded. */ }
  }
}
function ArchiveVideoPlayer({ source, poster, onPlaybackError }) {
  const videoRef = useRef(null);
  const [directArchive, setDirectArchive] = useState(false);
  const [rangeReady, setRangeReady] = useState(false);
  const resumeAt = useRef(0);
  const errorCallbackRef = useRef(onPlaybackError);
  errorCallbackRef.current = onPlaybackError;
  const proxySource = getArchiveStreamUrl(source);

  // Archive.org sometimes ignores Range and answers 200 with a multi-GB body. Do not
  // attach that source to <video>: probe the proxy, then the origin, before HTML5 loads it.
  useEffect(() => {
    let active = true;
    (async () => {
      if (proxySource !== source && await supportsArchiveByteRanges(proxySource)) {
        if (active) { setDirectArchive(false); setRangeReady(true); }
        return;
      }
      if (await supportsArchiveByteRanges(source)) {
        if (active) { setDirectArchive(true); setRangeReady(true); }
        return;
      }
      if (active) errorCallbackRef.current?.();
    })();
    return () => { active = false; };
  }, [proxySource, source]);

  useEffect(() => {
    if (directArchive) videoRef.current?.load();
  }, [directArchive, rangeReady]);

  const restorePlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    if (resumeAt.current > 0 && Number.isFinite(video.duration)) {
      video.currentTime = Math.min(resumeAt.current, Math.max(0, video.duration - 1));
    }
    video.play().catch(() => {});
  };

  const handleError = () => {
    if (!directArchive && proxySource !== source) {
      resumeAt.current = videoRef.current?.currentTime || 0;
      setDirectArchive(true);
      return;
    }
    errorCallbackRef.current?.();
  };

  if (!rangeReady) return <div className="player-loading" role="status"><span className="player-spinner" /><strong>Checking video stream…</strong><small>Preparing a range-supported source</small></div>;

  return <video ref={videoRef} controls autoPlay playsInline preload="auto" poster={poster || undefined} onError={handleError} onLoadedMetadata={restorePlayback}>
    <source src={directArchive ? source : proxySource} type="video/mp4" />
    <a href={source}>Open video source</a>
  </video>;
}


function getArchiveItemIdentifier(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (host !== 'archive.org' && !host.endsWith('.archive.org')) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (!['download', 'details', 'embed'].includes(parts[0]) || !parts[1]) return null;
    return decodeURIComponent(parts[1]);
  } catch { return null; }
}

function getArchiveVideoCandidates(files = []) {
  return files
    .filter(file => file && typeof file.name === 'string' && file.name.length < 500 && isFmp4FileName(file.name))
    .map(file => {
      const extension = file.name.split('.').pop().toLowerCase();
      const name = file.name.toLowerCase();
      const format = String(file.format || '').toLowerCase();
      let score = 0;
      if (extension === 'mp4' || extension === 'm4v' || extension === 'mpeg4') {
        score = 1000;
        if (name.endsWith('.ia.mp4')) score += 240;
        else if (format.includes('h.264') || format.includes('h264')) score += 150;
        else if (/_512kb\.mp4$/.test(name)) score += 80;
        if (file.source && file.source !== 'original') score += 10;
      }
      return { file, score, size: Number(file.size || 0) };
    })
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || right.size - left.size)
    .map(item => item.file);
}

function pickArchiveVideoFile(files = []) {
  return getArchiveVideoCandidates(files)[0] || null;
}

async function resolveArchivePlaybackSources(source, signal) {
  if (isHlsSource(source)) return [source];
  const directSource = isDirectVideoUrl(source) ? source : null;
  const identifier = getArchiveItemIdentifier(source);
  if (!identifier) return directSource ? [directSource] : [];

  // A previously selected IA fast-start derivative is already the best low-latency option.
  if (directSource && (/\.ia\.mp4(?:$|\?)/i.test(directSource) || /_512kb\.mp4(?:$|\?)/i.test(directSource))) {
    return [directSource];
  }

  try {
    const metadataUrl = 'https://archive.org/metadata/' + encodeURIComponent(identifier) + '/files?start=0&count=500';
    const response = await fetch(metadataUrl, {
      headers: { Accept: 'application/json' },
      cache: 'force-cache',
      signal,
    });
    if (!response.ok) throw new Error('Archive metadata unavailable');
    const metadata = await response.json();
    const files = Array.isArray(metadata.result) ? metadata.result : (Array.isArray(metadata.files) ? metadata.files : []);
    const candidates = getArchiveVideoCandidates(files)
      .slice(0, 5)
      .map(file => makeArchiveDownloadUrl(identifier, file.name));
    if (directSource && !candidates.includes(directSource)) candidates.push(directSource);
    return candidates.slice(0, 6);
  } catch {
    return directSource ? [directSource] : [];
  }
}

async function fetchArchiveCatalog(searchParams) {
  if (searchParams.get('categories') === '1') {
    return { data: { categories: ['Archive.org'] }, cache: 'ARCHIVE-FALLBACK' };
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

  const searchResponse = await fetch(searchUrl.toString(), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(9000) });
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
      if (index + batchIndex < 4) {
        try {
          const metadataResponse = await fetch('https://archive.org/metadata/' + encodeURIComponent(identifier), {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(6000),
          });
          if (metadataResponse.ok) {
            const metadataData = await metadataResponse.json();
            const file = pickArchiveVideoFile(metadataData.files);
            if (file) movieLink = makeArchiveDownloadUrl(identifier, file.name);
          }
        } catch { /* Details embed remains playable if file metadata is unavailable. */ }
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

  return {
    data: { movies, total: Number(searchData?.response?.numFound || movies.length), limit, offset },
    cache: 'ARCHIVE-FALLBACK',
  };
}

async function fetchCatalogData(searchParams) {
  const query = searchParams.toString();

  // All catalogue views, including category filters, use the same version-aware edge cache.

  try {
    const response = await fetch(CATALOG_EDGE_URL + '/catalog' + (query ? '?' + query : ''), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    if (response.ok) {
      const data = await response.json();
      writeCachedCatalogue(searchParams, data);
      return {
        data,
        cache: response.headers.get('X-Cache') || response.headers.get('X-Edge-Cache') || 'EDGE',
      };
    }
  } catch { /* Cloudflare quota/network failures fall through to Vercel, then Archive.org. */ }

  try {
    const directParams = new URLSearchParams(searchParams);
    directParams.set('edgeCache', '1');
    const response = await fetch('/api/movies?' + directParams.toString(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    if (response.ok) {
      const data = await response.json();
      const catalogue = data.movies ? { ...data, movies: data.movies.map(movie => ({ ...movie, direct_archive: true })) } : data;
      writeCachedCatalogue(searchParams, catalogue);
      return {
        data: catalogue,
        cache: 'VERCEL-DIRECT',
      };
    }
  } catch { /* Vercel Hobby limits/outages fall through to Archive.org. */ }

  try {
    const fallback = await fetchArchiveCatalog(searchParams);
    writeCachedCatalogue(searchParams, fallback.data);
    return fallback;
  } catch (error) {
    const stale = readCachedCatalogue(searchParams);
    if (stale) return { data: stale, cache: 'LOCAL-STALE' };
    throw error;
  }
}

function MovieBrowser() {
  const [movies, setMovies] = useState([]);
  const [categories, setCategories] = useState([]);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState(null);
  const [selectedEpisodeIndex, setSelectedEpisodeIndex] = useState(0);
  const selectedEpisodes = useMemo(() => normalizeEpisodeLinks(selected), [selected]);
  const selectedEpisode = selectedEpisodes[selectedEpisodeIndex] || selectedEpisodes[0] || null;
  const [playback, setPlayback] = useState({ status: 'idle', sources: [], index: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [cache, setCache] = useState('');
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [installPrompt, setInstallPrompt] = useState(null);
  const [showInstallNotice, setShowInstallNotice] = useState(false);
  const [installHelp, setInstallHelp] = useState(false);

  const pageSize = 24;
  const params = useMemo(() => {
    const p = new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize) });
    if (query.trim()) p.set('q', query.trim());
    if (category) p.set('category', category);
    return p.toString();
  }, [query, category, page]);

  useEffect(() => {
    let active = true;
    let controller = null;
    const refreshCategories = () => {
      controller?.abort();
      controller = new AbortController();
      fetchCategoryOptions(controller.signal)
        .then(next => { if (active) setCategories(next); })
        .catch(() => {});
    };
    const refreshAll = () => {
      refreshCategories();
      setCatalogRefresh(value => value + 1);
    };
    const onStorage = event => {
      if (event.key === MOVIE_CHANGE_KEY) refreshAll();
    };
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('reelbox-movies') : null;
    if (channel) channel.onmessage = event => {
      if (event.data?.type === 'changed') refreshAll();
    };
    refreshCategories();
    window.addEventListener('storage', onStorage);
    return () => {
      active = false;
      controller?.abort();
      channel?.close();
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    fetchCatalogData(new URLSearchParams(params))
      .then(({ data, cache }) => ({ data, cache }))
      .then(({ data, cache: cacheStatus }) => {
        if (!active) return;
        setMovies(data.movies || []);
        setTotal(data.total || 0);
        setCache(cacheStatus);
      })
      .catch(e => { if (active) setError(e.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [params, catalogRefresh]);

  useEffect(() => {
    let deferred = null;
    let active = true;
    const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    const checkInstallState = async (forcePrompt = false) => {
      if (!active || isStandalone()) { setShowInstallNotice(false); return; }
      const canCheckInstalled = typeof navigator.getInstalledRelatedApps === 'function';
      const wasInstalled = localStorage.getItem('reelbox-pwa-installed') === '1';
      if (!canCheckInstalled && wasInstalled) { setShowInstallNotice(false); return; }
      let installed = false;
      if (canCheckInstalled) {
        try { installed = (await navigator.getInstalledRelatedApps()).some(app => app.platform === 'webapp'); }
        catch { /* Browser does not expose install-state checks. */ }
      }
      if (!active) return;
      if (installed) {
        localStorage.setItem('reelbox-pwa-installed', '1');
        localStorage.setItem('reelbox-install-last-check', String(Date.now()));
        setShowInstallNotice(false);
        return;
      }
      const lastCheck = Number(localStorage.getItem('reelbox-install-last-check') || 0);
      const dismissedUntil = Number(localStorage.getItem('reelbox-install-dismissed-until') || 0);
      if (forcePrompt || !lastCheck || Date.now() - lastCheck >= INSTALL_CHECK_INTERVAL) {
        localStorage.setItem('reelbox-install-last-check', String(Date.now()));
        localStorage.removeItem('reelbox-pwa-installed');
        if (Date.now() >= dismissedUntil && (deferred || wasInstalled)) setShowInstallNotice(true);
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
      localStorage.setItem('reelbox-pwa-installed', '1');
      localStorage.setItem('reelbox-install-last-check', String(Date.now()));
      localStorage.removeItem('reelbox-install-dismissed-until');
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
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
    localStorage.setItem('reelbox-install-dismissed-until', String(Date.now() + INSTALL_CHECK_INTERVAL));
  }

  function updateSearch(nextQuery) {
    setPage(0);
    setQuery(nextQuery);
  }

  function updateCategory(nextCategory) {
    setPage(0);
    setCategory(nextCategory);
  }

  const archivePlayerUrl = selectedEpisode ? getArchiveEmbedUrl(selectedEpisode.url) : null;
  const activeVideoSource = playback.sources[playback.index] || null;

  useEffect(() => {
    if (!selected) {
      setPlayback({ status: 'idle', sources: [], index: 0 });
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    setPlayback({ status: 'resolving', sources: [], index: 0 });
    resolveArchivePlaybackSources(selectedEpisode?.url || selected.movie_link, controller.signal)
      .then(sources => {
        if (!active) return;
        setPlayback(sources.length
          ? { status: 'ready', sources, index: 0 }
          : { status: 'fallback', sources: [], index: 0 });
      })
      .catch(() => {
        if (active) setPlayback({ status: 'fallback', sources: [], index: 0 });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selected?.id, selectedEpisode?.url]);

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
      <a className="brand" href="/" aria-label="Reelsbox home"><span className="brand-mark">R</span><span className="brand-name">REELSBOX</span></a>
      <nav className="top-nav"><a className="admin-tab" href="/admin">ADMIN</a></nav>
    </header>
    <nav className="category-nav" aria-label="Browse movie categories">
      <button
        type="button"
        className={'category-chip' + (category === '' ? ' active' : '')}
        aria-pressed={category === ''}
        onClick={() => updateCategory('')}
      >All</button>
      {categories.map(c => (
        <button
          type="button"
          className={'category-chip' + (category === c ? ' active' : '')}
          aria-pressed={category === c}
          key={c}
          onClick={() => updateCategory(c)}
        >{c}</button>
      ))}
    </nav>
    <section className="browse-tools" aria-label="Find movies">
      <label className="search-box"><span aria-hidden="true">⌕</span><input value={query} onChange={e => updateSearch(e.target.value)} placeholder="Search movies..." aria-label="Search movies"/></label>
    </section>
    <section className="catalog">
      <div className="section-heading"><div><p className="eyebrow">THE COLLECTION</p><h2>{category || 'Browse films'}</h2></div><span className="count">{total.toLocaleString()} FILMS {cache ? '· CACHE ' + cache : ''}</span></div>
      {error && <div className="notice error">{error}. Please try again shortly.</div>}
      {loading ? <div className="grid">{Array.from({length:12},(_,i)=><div className="skeleton-card" key={i}/>)}</div>
      : movies.length ? <div className="grid">{movies.map(movie=><button className="movie-card" key={movie.id} onClick={()=>{ setSelected(movie); setSelectedEpisodeIndex(0); }}>
        <span className="poster-wrap"><img src={movie.poster || imageFallback} alt="" loading="lazy" onError={e=>{e.currentTarget.src=imageFallback}}/><span className="play-badge">▶</span></span>
        <span className="movie-meta"><strong>{movie.movie_name}</strong><small>{movie.category || 'UNCATEGORIZED'}</small></span>
      </button>)}</div>
      : !error && <div className="empty"><span>✳</span><h3>No films found</h3><p>Try another title or category.</p></div>}
      <div className="pagination"><button disabled={page===0 || loading} onClick={()=>setPage(p=>Math.max(0,p-1))}>← Previous</button><span>PAGE {page+1} OF {Math.max(1,Math.ceil(total/pageSize))}</span><button disabled={loading || (page+1)*pageSize>=total} onClick={()=>setPage(p=>p+1)}>Next →</button></div>
    </section>
    {showInstallNotice && <aside className="install-prompt" role="dialog" aria-label="Install Reelbox">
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
    {selected && <div className="modal-backdrop" role="presentation" onClick={()=>setSelected(null)}><section className="player-modal" role="dialog" aria-modal="true" aria-label={selected.movie_name} onClick={e=>e.stopPropagation()}>
      <div className="player-modal-top player-modal-top-clean">
        <button className="close" onClick={()=>setSelected(null)} aria-label="Close player">×</button>
      </div>
      {selectedEpisodes.length > 1 && <nav className="episode-tabs" aria-label="Choose episode">{selectedEpisodes.map((episode, index) => <button key={`${episode.url}-${index}`} type="button" className={'episode-tab' + (index === selectedEpisodeIndex ? ' active' : '')} aria-pressed={index === selectedEpisodeIndex} onClick={() => setSelectedEpisodeIndex(index)}>{episode.label}</button>)}</nav>}
      <div className="video-frame">
        {playback.status === 'idle' || playback.status === 'resolving'
          ? <div className="player-loading" role="status"><span className="player-spinner" /><strong>Preparing fast-start video…</strong><small>Finding the best browser-compatible Archive file</small></div>
          : activeVideoSource
            ? isHlsSource(activeVideoSource)
              ? <HlsVideoPlayer key={activeVideoSource} source={activeVideoSource} poster={selected.poster}
                  onPlaybackError={() => setPlayback(current => ({ ...current, status: 'fallback', sources: [], index: 0 }))} />
              : <ArchiveVideoPlayer key={activeVideoSource} source={activeVideoSource} poster={selected.poster}
                  onPlaybackError={() => setPlayback(current => current.index + 1 < current.sources.length ? { ...current, index: current.index + 1 } : { ...current, status: 'fallback', sources: [], index: 0 })} />
            : archivePlayerUrl
              ? <iframe key={archivePlayerUrl} title={selected.movie_name + ' — Internet Archive fallback player'} src={archivePlayerUrl} width="640" height="480" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowFullScreen loading="eager" referrerPolicy="strict-origin-when-cross-origin" />
              : <div className="player-unavailable"><strong>No browser-compatible video file was found.</strong><a href={selectedEpisode?.url || selected.movie_link} target="_blank" rel="noreferrer">Open the Archive source</a></div>}
      </div>
      <div className="player-info"><div><h2>{selected.movie_name}</h2></div><span className="download-caption">CLICK HERE TO DOWNLOAD DUAL AUDIO MOVIE (ENGLISH + HINDI)</span><a className="download-button" href={getDownloadUrl(selectedEpisode?.url || selected.movie_link, `${selected.movie_name} ${selectedEpisode?.label || ''}`, selected.direct_archive)} aria-label={'Download ' + selected.movie_name + ' ' + (selectedEpisode?.label || '')} download>DOWNLOAD {selectedEpisode?.label || 'NOW'} ↓</a></div>
    </section></div>}
  </main>;
}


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
  const [manualMovie, setManualMovie] = useState({ movie_name: '', category: '', poster: '', movie_links: EMPTY_EPISODE_JSON });
  const [manualBusy, setManualBusy] = useState(false);
  const [manualMessage, setManualMessage] = useState('');
  const [adminMovies, setAdminMovies] = useState([]);
  const [editingId, setEditingId] = useState(null);
  const [adminLoading, setAdminLoading] = useState(false);
  const [availableCategories, setAvailableCategories] = useState([]);
  const [cacheStatus, setCacheStatus] = useState(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetchCategoryOptions(controller.signal).then(setAvailableCategories).catch(() => {});
    return () => controller.abort();
  }, []);

  async function loadCacheStatus(authToken = token) {
    if (!authToken.trim()) return;
    try {
      const response = await fetch('/api/movies?syncStatus=1', { headers: { Authorization: 'Bearer ' + authToken.trim() }, cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load cache status.');
      setCacheStatus(data);
    } catch (err) { setSyncMessage(err.message || 'Cache status is unavailable.'); }
  }

  async function syncDatabase() {
    if (syncBusy) return;
    setSyncBusy(true);
    setSyncMessage('');
    try {
      const response = await fetch('/api/movies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() },
        body: JSON.stringify({ action: 'syncDB' }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Database sync failed.');
      setCacheStatus({ configured: true, active: true, pendingChanges: false, version: data.version, syncedAt: data.syncedAt, movieCount: data.movieCount, bytes: data.bytes });
      setSyncMessage(`Sync successful — ${data.movieCount} movies are live; cleaned ${data.clearedLegacyKeys || 0} old cache keys. Edge caches refresh within 15 seconds.`);
      announceMovieChange();
      await fetchCategoryOptions().then(setAvailableCategories).catch(() => {});
    } catch (err) {
      setSyncMessage(err.message || 'Database sync failed. The previous cache remains active.');
      await loadCacheStatus();
    } finally { setSyncBusy(false); }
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
        loadCacheStatus(saved);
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
      await loadAdminMovies(authToken);
      await loadCacheStatus(authToken);
    } catch (err) { setError(err.message || 'Could not verify password.'); }
    finally { setAuthBusy(false); }
  }

  async function deleteMovie(id) {
    if (!window.confirm('Delete this movie from the public catalogue?')) return;
    try {
      const response = await fetch('/api/movies', { method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() }, body: JSON.stringify({ id }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Delete failed.');
      setAdminMovies(rows => rows.filter(movie => String(movie.id) !== String(id)));
      setManualMessage('Movie deleted from Neon. The public catalogue stays on the previous cache until you run syncDB.');
      await loadCacheStatus();
    } catch (err) { setError(err.message || 'Delete failed.'); }
  }

  function editMovie(movie) {
    setEditingId(movie.id);
    setManualMovie({ movie_name: movie.movie_name || '', category: movie.category || '', poster: movie.poster || '', movie_links: JSON.stringify(normalizeEpisodeLinks(movie), null, 2) });
    document.getElementById('movie-editor')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function publishMovie(event) {
    event.preventDefault();
    setManualMessage('');
    const parsedEpisodes = parseEpisodeLinksJson(manualMovie.movie_links);
    if (!parsedEpisodes.ok) { setManualMessage(parsedEpisodes.error); return; }
    setManualBusy(true);
    try {
      const response = await fetch('/api/movies', {
        method: editingId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token.trim() },
        body: JSON.stringify({ ...manualMovie, movie_links: parsedEpisodes.links, ...(editingId ? { id: editingId } : {}) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save movie.');
      if (data.unchanged) {
        setManualMessage('No changes detected. The existing catalogue cache was kept.');
        setManualMovie({ movie_name: '', category: '', poster: '', movie_links: EMPTY_EPISODE_JSON });
        setEditingId(null);
        return;
      }
      setManualMessage(editingId
        ? 'Movie updated in Neon. The public catalogue stays unchanged until you run syncDB.'
        : 'Movie saved in Neon. It will appear publicly after you run syncDB.');
      await loadCacheStatus();
      setManualMovie({ movie_name: '', category: '', poster: '', movie_links: EMPTY_EPISODE_JSON });
      setEditingId(null);
      await Promise.all([
        loadAdminMovies(),
        fetchCategoryOptions().then(setAvailableCategories),
      ]);
    } catch (err) { setManualMessage(err.message || 'Save failed.'); }
    finally { setManualBusy(false); }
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
      setResult(data);
      await loadCacheStatus();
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
        <p className="admin-copy">Search Internet Archive movie records and import playable files into your Neon catalog. Duplicate links and items without supported video files are skipped.</p>
        <section className="dashboard-section" id="catalogue-cache">
          <div className="dashboard-section-heading"><p className="eyebrow">PUBLIC CATALOGUE CACHE</p><h2>Database snapshot</h2><p>Movie edits and imports stay private to Neon until you run syncDB. Visitors continue seeing the last successful snapshot.</p></div>
          <div className="admin-stats">
            <div><strong>{cacheStatus?.active ? cacheStatus.movieCount : '—'}</strong><span>CACHED MOVIES</span></div>
            <div><strong>{cacheStatus?.active ? 'ACTIVE' : cacheStatus?.snapshotMissing ? 'MISSING' : 'NOT SYNCED'}</strong><span>SNAPSHOT</span></div>
            <div><strong>{cacheStatus ? (cacheStatus.pendingChanges ? 'YES' : 'NO') : '—'}</strong><span>PENDING CHANGES</span></div>
          </div>
          <p className="admin-security">{cacheStatus?.snapshotMissing ? 'The last snapshot is missing from Redis. Run syncDB to rebuild it; public requests are protected from showing unsynced Neon changes.' : cacheStatus?.syncedAt ? 'Last successful sync: ' + new Date(cacheStatus.syncedAt).toLocaleString() : 'No manual snapshot has been created yet. Run the first sync to publish the current Neon catalogue.'}</p>
          {cacheStatus?.bytes ? <p className="admin-security">Snapshot size: {(cacheStatus.bytes / 1024).toFixed(1)} KB · Version {cacheStatus.version}</p> : null}
          <button className="admin-submit" type="button" onClick={syncDatabase} disabled={syncBusy}>{syncBusy ? 'SYNCING DATABASE…' : '↻ syncDB'}</button>
          {syncMessage && <div className="admin-message" role="status">{syncMessage}</div>}
        </section>
        <section className="dashboard-section" id="movie-editor">
          <div className="dashboard-section-heading"><p className="eyebrow">YOUR MOVIE LIBRARY</p><h2>{editingId ? 'Edit movie' : 'Add your own movie'}</h2><p>Add one or more Internet Archive episode URLs in the JSON array. Every playable file is verified before the poster is published to the public catalog.</p></div>
          <form className="admin-form" onSubmit={publishMovie}>
            <label>MOVIE TITLE<input value={manualMovie.movie_name} onChange={e => setManualMovie({...manualMovie, movie_name:e.target.value})} placeholder="Movie title" maxLength={240} required /></label>
            <div className="admin-fields">
              <label>CATEGORY<input list="reelbox-category-options" value={manualMovie.category} onChange={e => setManualMovie({...manualMovie, category:e.target.value})} placeholder="e.g. Action, Romantic, Animation, Kids Cartoon" maxLength={100} /></label>
              <label>POSTER IMAGE URL<input value={manualMovie.poster} onChange={e => setManualMovie({...manualMovie, poster:e.target.value})} placeholder="https://..." type="url" /></label>
            </div>
            <label>EPISODE LINKS — JSON ARRAY<textarea className="episode-json-input" value={manualMovie.movie_links} onChange={e => setManualMovie({...manualMovie, movie_links:e.target.value})} spellCheck="false" rows={8} required aria-describedby="episode-json-help" /></label>
            <p id="episode-json-help" className="admin-security">Har episode ka label aur Archive.org URL isi aik box mein dein. Har URL metadata se verify hoga; maximum 100 episodes.</p>
            <button className="admin-submit" type="submit" disabled={manualBusy}>{manualBusy ? 'SAVING…' : editingId ? 'SAVE MOVIE CHANGES ↗' : 'PUBLISH TO USER CATALOG ↗'}</button>
            {editingId && <button className="admin-clear" type="button" onClick={() => { setEditingId(null); setManualMovie({ movie_name: '', category: '', poster: '', movie_links: EMPTY_EPISODE_JSON }); }}>CANCEL EDIT</button>}
          </form>
          {manualMessage && <div className="admin-message" role="status">{manualMessage}</div>}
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
          {result && <section className="admin-result" aria-live="polite"><div className="admin-stats"><div><strong>{result.importedCount}</strong><span>IMPORTED</span></div><div><strong>{result.skippedCount}</strong><span>SKIPPED</span></div><div><strong>{result.totalFound}</strong><span>FOUND</span></div></div><p>{result.message}</p>{result.imported?.length > 0 && <div className="admin-imported">{result.imported.map(movie => <div key={movie.id}><strong>{movie.movie_name}</strong><span>{movie.category}</span></div>)}</div>}<a className="admin-view" href="/">VIEW PUBLIC CATALOG ↗</a></section>}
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

export default function App() {
  return window.location.pathname === '/admin' ? <AdminPanel /> : <MovieBrowser />;
}
