import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ARCHIVE_STREAM_PROXY, ARCHIVE_WORKER_QUOTA_RESET_KEY, FMP4_INITIAL_RANGE_CHUNK_BYTES, FMP4_RANGE_CHUNK_BYTES, getFmp4RangeChunkBytes, getArchiveStreamUrl, getArchiveDownloadProxyUrl, isFmp4FileName, getNextUtcMidnight, isArchiveWorkerCircuitOpen, recordArchiveWorkerFailure, clearArchiveWorkerCircuit, addArchiveStreamProxyFallbacks } from './archiveStream.js';

test('stages small startup ranges and retains high-throughput steady-state chunks', () => {
  assert.equal(FMP4_INITIAL_RANGE_CHUNK_BYTES, 1024 * 1024);
  assert.equal(FMP4_RANGE_CHUNK_BYTES, 8 * 1024 * 1024);
  assert.ok(FMP4_INITIAL_RANGE_CHUNK_BYTES < FMP4_RANGE_CHUNK_BYTES);
  assert.equal(getFmp4RangeChunkBytes(0), FMP4_INITIAL_RANGE_CHUNK_BYTES);
  assert.equal(getFmp4RangeChunkBytes(41075664, true), FMP4_INITIAL_RANGE_CHUNK_BYTES);
  assert.equal(getFmp4RangeChunkBytes(1048576), FMP4_RANGE_CHUNK_BYTES);
});

test('routes Archive.org MP4 playback through the Dec 5 range-cached Worker', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0';
  const result = new URL(getArchiveStreamUrl(source));
  assert.equal(result.origin, ARCHIVE_STREAM_PROXY);
  assert.match(result.pathname, /^\/stream\/[A-Za-z0-9_-]+$/);
  const streamKey = result.pathname.split('/').pop();
  assert.equal(JSON.parse(Buffer.from(streamKey, 'base64url').toString('utf8')).directUrl, source);
});

test('allows Archive.org storage subdomains and preserves encoded filenames', () => {
  const source = 'https://ia800504.us.archive.org/12/items/example/a%20movie.mp4';
  const result = new URL(getArchiveStreamUrl(source));
  assert.match(result.pathname, /^\/stream\/[A-Za-z0-9_-]+$/);
  assert.equal(JSON.parse(Buffer.from(result.pathname.split('/').pop(), 'base64url').toString('utf8')).directUrl, source);
});

test('does not rewrite non-Archive, insecure, non-download, or non-MP4 URLs', () => {
  for (const source of [
    'https://example.com/video.mp4',
    'http://archive.org/download/id/video.mp4',
    'https://notarchive.org/download/id/video.mp4',
    'https://archive.org/details/id',
    'https://archive.org/download/id/video.webm',
  ]) {
    assert.equal(getArchiveStreamUrl(source), source);
  }
});

test('only accepts MP4-family Archive files for the fMP4 player', () => {
  assert.equal(isFmp4FileName('video.mp4'), true);
  assert.equal(isFmp4FileName('video.ia.mp4'), true);
  assert.equal(isFmp4FileName('folder/video.m4v'), true);
  assert.equal(isFmp4FileName('video.webm'), false);
  assert.equal(isFmp4FileName('video.ogv'), false);
  assert.equal(isFmp4FileName('video.m3u8'), false);
});


test('uses the edge proxy only when browser hints identify a constrained connection', async () => {
  const { prefersEdgeStreamProxy } = await import('./archiveStream.js');
  assert.equal(prefersEdgeStreamProxy({ effectiveType: 'slow-2g' }), true);
  assert.equal(prefersEdgeStreamProxy({ effectiveType: '2g' }), true);
  assert.equal(prefersEdgeStreamProxy({ effectiveType: '3g' }), true);
  assert.equal(prefersEdgeStreamProxy({ effectiveType: '4g' }), false);
  assert.equal(prefersEdgeStreamProxy({ effectiveType: '4g', saveData: true }), true);
  assert.equal(prefersEdgeStreamProxy(undefined), false);
});

test('builds a range proxy URL for Archive MP4s without rewriting the origin URL', async () => {
  const { getArchiveStreamProxyUrl } = await import('./archiveStream.js');
  const source = 'https://ia800504.us.archive.org/12/items/example/a%20movie.ia.mp4?download=0';
  const proxy = new URL(getArchiveStreamProxyUrl(source));
  assert.equal(proxy.origin, 'https://archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.match(proxy.pathname, /^\/stream\/[A-Za-z0-9_-]+$/);
  assert.equal(JSON.parse(Buffer.from(proxy.pathname.split('/').pop(), 'base64url').toString('utf8')).directUrl, source);
  assert.equal(getArchiveStreamProxyUrl('https://example.com/video.mp4'), null);
  assert.equal(getArchiveStreamProxyUrl('http://archive.org/download/id/video.mp4'), null);
  assert.equal(getArchiveStreamProxyUrl('https://archive.org/details/id'), null);
});



test('builds a streaming attachment URL for one-click downloads', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4';
  const result = new URL(getArchiveDownloadProxyUrl(source, 'feature.ia.mp4'));
  assert.equal(result.origin, ARCHIVE_STREAM_PROXY);
  assert.equal(result.pathname, '/download');
  assert.equal(result.searchParams.get('url'), source);
  assert.equal(result.searchParams.has('download'), false);
  assert.equal(result.searchParams.get('name'), 'feature.ia.mp4.mp4');
  assert.equal(result.searchParams.has('filename'), false);
  assert.equal(getArchiveDownloadProxyUrl('https://example.com/video.mp4', 'video.mp4'), null);
});


test('prefers direct Archive CDN sources and keeps Cloudflare Worker as fallback', async () => {
  const { addArchiveStreamProxyFallbacks } = await import('./archiveStream.js');
  const direct = { server: 'D1', fileName: 'film.ia.mp4', url: 'https://ia801.us.archive.org/12/items/id/film.ia.mp4' };
  const direct2 = { server: 'D2', fileName: 'film.ia.mp4', url: 'https://ia802.us.archive.org/12/items/id/film.ia.mp4' };
  const ordered = addArchiveStreamProxyFallbacks([direct, direct2]);
  assert.equal(ordered[0].url, direct.url);
  assert.equal(ordered[0].server, 'D1');
  assert.equal(ordered[1].url, direct2.url);
  assert.equal(ordered[1].server, 'D2');
  assert.equal(new URL(ordered[2].url).hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(ordered[2].server, 'CLOUDFLARE-WORKER');
  assert.equal(ordered.length, 3, 'same item/file must have only one Worker fallback across storage hosts');
  const nonArchive = { server: 'OTHER', url: 'https://example.com/video.mp4' };
  assert.deepEqual(addArchiveStreamProxyFallbacks([nonArchive]), [nonArchive]);
});


test('uses native HTML5 playback with Archive-direct and Worker fallback; downloads use the proxy attachment route', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /getArchiveDownloadProxyUrl\(/);
  assert.match(app, /anchor\.download =/);
  assert.match(app, /anchor\.click\(\)/);
  assert.doesNotMatch(app, /window\.location\.assign\(downloadTargetUrl\)/);
  assert.match(app, /const downloadUrl = getArchiveDirectDownloadUrl\(/);
  assert.match(app, /addArchiveStreamProxyFallbacks/);
  assert.ok(app.includes("<video key={'html5:'"));
  assert.ok(app.includes('onError={() => { setIsBuffering(false); advanceStreamSource(activeVideoSource.url); }}'));
  assert.doesNotMatch(app, /MP4BoxPlayer/);
  assert.doesNotMatch(app, /downloadTargetUrl[^\\n]*target="_blank"/);
  assert.doesNotMatch(app, /HlsVideoPlayer|hls\\.js|<iframe[^>]+fallback player/i);
});


test('routes downloads through the canonical proxy attachment endpoint', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /getArchiveDownloadProxyUrl\(/);
  assert.match(app, /anchor\.download =/);
  assert.match(app, /anchor\.click\(\)/);
  assert.doesNotMatch(app, /window\.open\(/);
  assert.doesNotMatch(app, /downloadTargetUrl[^\n]*target="_blank"/);
  const worker = await readFile(new URL('../../cloudflare/archive-movie-proxy.js', import.meta.url), 'utf8');
  assert.match(worker, /url\.pathname === "\/download"/);
  assert.match(worker, /responseHeaders\.set\("Content-Disposition"/);
  assert.match(worker, /"Access-Control-Expose-Headers"/);
  assert.match(worker, /"X-Content-Type-Options", "nosniff"/);
});


test('keeps the last rendered video frame visible and renders one compact seek/buffering spinner', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.ok(app.includes('const [hasPlayedFrame, setHasPlayedFrame] = useState(false)'));
  assert.ok(app.includes('if (event.currentTarget.currentTime > 0) setHasPlayedFrame(true)'));
  assert.ok(app.includes('onSeeking={event => {'));
  assert.ok(app.includes('if (!video.paused && hasPlayedFrame) setIsBuffering(true)'));
  assert.ok(app.includes('onWaiting={event => {'));
  assert.ok(app.includes('onStalled={event => {'));
  assert.ok(app.includes('onSeeked={event => { setIsBuffering(false)'));
  assert.ok(app.includes("onCanPlay={() => { if (activeVideoSource?.server === 'CLOUDFLARE-WORKER') recordArchiveWorkerSuccess(); setIsBuffering(false)"));
  assert.ok(app.includes('onCanPlayThrough={() => { setIsBuffering(false)'));
  assert.ok(app.includes('onPlaying={() => { setHasPlayedFrame(true); setIsBuffering(false)'));
  assert.ok(app.includes('onPause={event => {'));
  assert.ok(app.includes('onLoadStart={() => setPlayerStatus(\'loading\')}'));
  assert.ok(app.includes("(!hasPlayedFrame && playerStatus === 'loading' || hasPlayedFrame && isBuffering)"));
  assert.equal((app.match(/className="player-buffering-overlay"/g) || []).length, 0, 'secondary buffering overlay must be removed');
  assert.equal((app.match(/className="player-stream-overlay"/g) || []).length, 2, 'one loading/buffering overlay plus the separate error message overlay');
  assert.ok(app.includes("width: '36px', height: '36px'"));
  assert.ok(app.includes("background: hasPlayedFrame ? 'transparent' : 'rgba(0,0,0,0.78)'"));
  assert.ok(app.includes("background: 'rgba(0,0,0,0.20)'"));
  assert.ok(app.includes("pointerEvents: 'none'"));
  assert.ok(app.includes('[selected?.id, selectedVideoLink]'));
});


test('keeps Adsterra placements isolated and persistent across React remounts', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  const banner = await readFile(new URL('../components/AdBanner.jsx', import.meta.url), 'utf8');
  const frame = await readFile(new URL('../../public/adsterra-native-frame.js', import.meta.url), 'utf8');
  const styles = await readFile(new URL('../index.css', import.meta.url), 'utf8');

  assert.match(app, /window\.__REELBOX_ADS_RUNTIME_STARTED__/);
  assert.match(app, /window\.__REELBOX_SOCIAL_BAR_LOADED__ = true/);
  assert.match(app, /socialObserver\.observe\(document\.body/);
  assert.match(app, /surface\.setAttribute\('data-reelbox-social-surface', 'true'\)/);
  assert.match(app, /window\.addEventListener\('click', markPopunderGesture, true\)/);
  assert.match(app, /\.view-all-button, \.category-back-button, \.pagination button/);
  assert.match(app, /\.player-modal, \.modal-backdrop, video, \.shelf-movie-card, \.movie-card, \.download-button, \.close, \.episode-tab/);
  assert.match(app, /const cooldownMs = 600000/);
  assert.match(app, /const storageKey = 'reelbox_popunder_last_ts'/);
  assert.match(app, /window\.localStorage\.getItem\(storageKey\)/);
  assert.match(app, /window\.localStorage\.setItem\(storageKey, String\(timestamp\)\)/);
  assert.match(app, /window\.__REELBOX_POPUNDER_LAST_TS__/);
  assert.match(app, /cooldownMs - elapsed/);
  assert.doesNotMatch(app, /15 \* 60 \* 1000|session-count|sessionCount >=/);
  assert.match(app, /<AdBanner inModal=\{Boolean\(selected\)\} \/>/);
  assert.match(app, /id="adsterra-banner-browse-anchor"/);
  assert.match(app, /id="adsterra-banner-modal-anchor"/);
  assert.equal((app.match(/<AdBanner\b/g) || []).length, 1);

  assert.match(banner, /container-58e04f4bf1f5bb00db9df46d9d7008b3/);
  assert.match(banner, /srcDoc=\{srcDoc\}/);
  assert.match(banner, /referrerPolicy="strict-origin-when-cross-origin"/);
  assert.match(banner, /adsterra-native-frame\.js/);
  assert.match(frame, /containerId/);
  assert.match(frame, /script\.onerror/);
  assert.match(frame, /slot\.parentNode\.insertBefore\(script, slot\)/);
  assert.doesNotMatch(banner + frame, /document\.write\s*\(|\beval\s*\(/);

  assert.match(styles, /z-index: 9000 !important/);
  assert.match(styles, /body > \*:not\(#root\):not\(\[data-reelbox-social-surface\]\)/);
  assert.match(styles, /reelbox-video-active body > div\[style\*="position: fixed"\]:not\(\[data-reelbox-social-surface\]\)/);
  assert.match(styles, /not\(\[data-reelbox-social-surface\]\)\s*\{\s*visibility: hidden/);
  assert.doesNotMatch(styles, /\.ad-banner-modal\s*\{\s*display:\s*none/);
  assert.doesNotMatch(styles, /html\.reelbox-video-fullscreen body iframe\[src\*="bancadeltempoidea\.org"\]\{display:none/);
});


test('429 and Cloudflare 1027 quota errors trip the Worker until the next UTC midnight', () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  clearArchiveWorkerCircuit();
  const now = Date.UTC(2027, 0, 1, 18, 30, 0);
  const expectedReset = Date.UTC(2027, 0, 2, 0, 0, 0);
  assert.equal(getNextUtcMidnight(now), expectedReset);
  const quota = recordArchiveWorkerFailure({ status: 429 }, now);
  assert.equal(quota.opened, true);
  assert.equal(quota.resetAtUtc, expectedReset);
  assert.equal(storage.get(ARCHIVE_WORKER_QUOTA_RESET_KEY), String(expectedReset));
  assert.equal(isArchiveWorkerCircuitOpen(now), true);
  assert.equal(isArchiveWorkerCircuitOpen(expectedReset - 1), true);
  assert.equal(isArchiveWorkerCircuitOpen(expectedReset), false);
  assert.equal(recordArchiveWorkerFailure({ status: 403, proxyError: 'QUOTA_EXCEEDED' }, now).reason, 'quota');
  assert.equal(recordArchiveWorkerFailure({ status: 403, body: 'Cloudflare error 1027' }, now).reason, 'quota');
  clearArchiveWorkerCircuit();
  delete globalThis.localStorage;
});

test('open quota circuit sends playback directly to Archive and re-enables Worker after UTC midnight', () => {
  const originalNow = Date.now;
  const now = originalNow() + 1000;
  const nextUtcDay = getNextUtcMidnight(now);
  try {
    Date.now = () => now;
    clearArchiveWorkerCircuit();
    recordArchiveWorkerFailure({ status: 429 }, now);
    const direct = { server: 'D1', url: 'https://ia801.us.archive.org/12/items/id/movie.mp4' };
    assert.deepEqual(addArchiveStreamProxyFallbacks([direct]), [direct]);
    assert.equal(getArchiveDownloadProxyUrl(direct.url, 'movie.mp4'), direct.url);
    assert.equal(isArchiveWorkerCircuitOpen(nextUtcDay), false);
    Date.now = () => nextUtcDay;
    const recovered = addArchiveStreamProxyFallbacks([direct]);
    assert.equal(recovered.length, 2);
    assert.equal(recovered[1].server, 'CLOUDFLARE-WORKER');
  } finally {
    Date.now = originalNow;
    clearArchiveWorkerCircuit();
  }
});

test('two consecutive Worker 503/network failures open a short 20-minute cooldown', () => {
  clearArchiveWorkerCircuit();
  const now = Date.UTC(2027, 0, 1, 12, 0, 0);
  assert.equal(recordArchiveWorkerFailure({ status: 503 }, now).opened, false);
  const second = recordArchiveWorkerFailure({ networkError: true }, now + 1000);
  assert.equal(second.opened, true);
  assert.equal(second.resetAtUtc, now + 1000 + 20 * 60 * 1000);
  assert.equal(isArchiveWorkerCircuitOpen(now + 2000), true);
  assert.equal(isArchiveWorkerCircuitOpen(second.resetAtUtc), false);
  clearArchiveWorkerCircuit();
});

test('deduplicates Worker fallbacks for the same Archive item/file across storage hosts', () => {
  clearArchiveWorkerCircuit();
  const sources = addArchiveStreamProxyFallbacks([{ server: 'D1', url: 'https://ia801.us.archive.org/12/items/id/movie.mp4' }, { server: 'D2', url: 'https://ia802.us.archive.org/12/items/id/movie.mp4' }]);
  assert.equal(sources.filter(source => source.server === 'CLOUDFLARE-WORKER').length, 1);
  assert.equal(sources.length, 3);
});

test('keeps the circuit breaker in memory when localStorage access is blocked', () => {
  clearArchiveWorkerCircuit();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('storage blocked'); } });
  const now = Date.UTC(2027, 0, 1, 9, 0, 0);
  recordArchiveWorkerFailure({ status: 429 }, now);
  assert.equal(isArchiveWorkerCircuitOpen(now), true);
  delete globalThis.localStorage;
  clearArchiveWorkerCircuit();
});


test('first Worker failure on the first probe after UTC reset reopens a 20-minute cooldown', () => {
  clearArchiveWorkerCircuit();
  const now = Date.UTC(2027, 0, 1, 23, 59, 0);
  const midnight = Date.UTC(2027, 0, 2, 0, 0, 0);
  recordArchiveWorkerFailure({ status: 429 }, now);
  assert.equal(isArchiveWorkerCircuitOpen(midnight), false);
  const firstProbe = recordArchiveWorkerFailure({ status: 503 }, midnight + 1000);
  assert.equal(firstProbe.opened, true);
  assert.equal(firstProbe.reason, 'post-reset-unavailable');
  assert.equal(firstProbe.resetAtUtc, midnight + 1000 + 20 * 60 * 1000);
  assert.equal(isArchiveWorkerCircuitOpen(midnight + 2000), true);
  clearArchiveWorkerCircuit();
});
