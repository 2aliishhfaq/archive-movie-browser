import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ARCHIVE_STREAM_PROXY,
  FMP4_RANGE_CHUNK_BYTES,
  getArchiveStreamUrl,
  getArchiveDownloadUrl,
  getArchiveMovieDownloadUrl,
  getArchiveMovieDirectDownloadUrl,
  isArchiveDownloadUrl,
  isFmp4FileName,
} from './archiveStream.js';

test('download button calls the attachment Worker directly in the current tab', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /className="download-button" href=\{downloadEndpoint \|\| undefined\} aria-disabled=\{!downloadEndpoint\}/);
  assert.match(app, /fetch\('\/api\/movies\?action=media-urls'/);
  assert.match(app, /const downloadEndpoint = activeSignedMedia\?\.downloadUrl \|\| ''/);
  assert.doesNotMatch(app, /downloadPageUrl/);
  assert.doesNotMatch(app, /download\.html/);
  assert.doesNotMatch(app, /className="download-button"[^>]*target=/);
  assert.match(app, /To download dual-audio movies, click DOWNLOAD VIDEO\./);
});

test('uses the proven eight MiB range block size after the startup block', () => {
  assert.equal(FMP4_RANGE_CHUNK_BYTES, 8 * 1024 * 1024);
});

test('routes Archive.org MP4 files through the range-aware stream proxy', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0';
  const result = new URL(getArchiveStreamUrl(source));
  assert.equal(result.origin, ARCHIVE_STREAM_PROXY);
  assert.equal(result.pathname, '/stream');
  assert.equal(result.searchParams.get('url'), source);
});

test('supports Archive.org storage subdomains and preserves encoded filenames', () => {
  const source = 'https://ia800504.us.archive.org/12/items/example/a%20movie.mp4';
  const result = new URL(getArchiveStreamUrl(source));
  assert.equal(result.pathname, '/stream');
  assert.equal(result.searchParams.get('url'), source);
});

test('does not proxy non-Archive, insecure, non-download, or non-MP4 URLs', () => {
  for (const source of [
    'https://example.com/video.mp4',
    'http://archive.org/download/id/video.mp4',
    'https://notarchive.org/download/id/video.mp4',
    'https://archive.org.evil.test/download/id/video.mp4',
    'https://archive.org/details/id',
    'https://archive.org/download/id/video.webm',
  ]) assert.equal(getArchiveStreamUrl(source), source);
});

test('recognizes MP4-family filenames only', () => {
  assert.equal(isFmp4FileName('video.mp4'), true);
  assert.equal(isFmp4FileName('video.ia.mp4'), true);
  assert.equal(isFmp4FileName('folder/video.m4v'), true);
  assert.equal(isFmp4FileName('video.webm'), false);
  assert.equal(isFmp4FileName('video.ogv'), false);
  assert.equal(isFmp4FileName('video.m3u8'), false);
});

test('keeps Archive.org downloads direct with the origin attachment flag', () => {
  const source = 'https://archive.org/download/example-film/feature.mp4?download=0';
  const result = new URL(getArchiveDownloadUrl(source));
  assert.equal(result.origin, 'https://archive.org');
  assert.equal(result.searchParams.get('download'), '1');
  assert.equal(isArchiveDownloadUrl(result.toString()), true);
});

test('rejects unsafe or malformed download URLs', () => {
  assert.equal(getArchiveDownloadUrl('http://archive.org/download/id/movie.mp4'), 'http://archive.org/download/id/movie.mp4');
  assert.equal(getArchiveDownloadUrl('not a URL'), '');
  assert.equal(isArchiveDownloadUrl('https://archive.org.evil.test/download/id/movie.mp4'), false);
});


test('download action targets the Worker attachment endpoint without an intermediate page', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /fetch\('\/api\/movies\?action=media-urls'/);
  assert.match(app, /const downloadEndpoint = activeSignedMedia\?\.downloadUrl \|\| ''/);
  assert.match(app, /href=\{downloadEndpoint \|\| undefined\}/);
  assert.doesNotMatch(app, /download\.html/);
  assert.doesNotMatch(app, /target="_blank"/);
  assert.doesNotMatch(app, /getArchiveMovieDirectDownloadUrl\(selectedVideoLink, downloadFileName\)/);
});

test('movie downloads point directly to the canonical Archive.org MP4 attachment URL', () => {
  const result = new URL(getArchiveMovieDirectDownloadUrl(
    'https://archive.org/details/example-film',
    'Season 1/episode 02.ia.mp4'
  ));
  assert.equal(result.origin, 'https://archive.org');
  assert.equal(result.pathname, '/download/example-film/Season%201/episode%2002.ia.mp4');
  assert.equal(result.searchParams.get('download'), '1');
});

test('movie download can derive its MP4 filename from the published Archive download URL', () => {
  const result = new URL(getArchiveMovieDirectDownloadUrl(
    'https://archive.org/download/example-film/feature%20cut.mp4'
  ));
  assert.equal(result.origin, 'https://archive.org');
  assert.equal(result.pathname, '/download/example-film/feature%20cut.mp4');
  assert.equal(result.searchParams.get('download'), '1');
});

test('direct Archive download rejects unsafe hosts, path traversal, and non-MP4 files', () => {
  for (const [source, file] of [
    ['https://example.com/details/example', 'movie.mp4'],
    ['http://archive.org/details/example', 'movie.mp4'],
    ['https://archive.org.evil.test/details/example', 'movie.mp4'],
    ['https://archive.org/details/example', '../private.mp4'],
    ['https://archive.org/details/example', 'folder/../../private.mp4'],
    ['https://archive.org/details/example', 'movie.mkv'],
    ['https://archive.org/details/example', ''],
  ]) assert.equal(getArchiveMovieDirectDownloadUrl(source, file), '');
});

test('player download link is a same-tab Worker attachment request', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /fetch\('\/api\/movies\?action=media-urls'/);
  assert.match(app, /const downloadEndpoint = activeSignedMedia\?\.downloadUrl \|\| ''/);
  assert.match(app, /href=\{downloadEndpoint \|\| undefined\}/);
  assert.doesNotMatch(app, /href=\{downloadPageUrl \|\| undefined\}/);
  assert.doesNotMatch(app, /target="_blank"/);
  assert.doesNotMatch(app, /download\.html/);
  assert.doesNotMatch(app, /getArchiveMovieDirectDownloadUrl\(selectedVideoLink, downloadFileName\)/);
});

test('legacy Archive download helper adds the origin attachment flag for compatibility', () => {
  const source = 'https://archive.org/download/example-film/feature.ia.mp4?download=0&source=reelbox';
  const result = new URL(getArchiveDownloadUrl(source));
  assert.equal(result.pathname, '/download/example-film/feature.ia.mp4');
  assert.equal(result.searchParams.get('download'), '1');
  assert.equal(result.searchParams.get('source'), 'reelbox');
});


test('download action exposes only a ReelBox Worker URL and a numeric published movie id', async () => {
  const source = 'https://archive.org/download/private-film/feature.ia.mp4';
  const result = new URL(getArchiveMovieDownloadUrl('59', 2));
  assert.equal(result.origin, ARCHIVE_STREAM_PROXY);
  assert.equal(result.pathname, '/download');
  assert.equal(result.searchParams.get('id'), '59');
  assert.equal(result.searchParams.get('episode'), '2');
  assert.equal(result.searchParams.has('url'), false);
  assert.equal(result.toString().includes(source), false);
});

test('download URL rejects non-database ids and invalid episode indexes', () => {
  for (const [id, episode] of [['archive-private', 0], ['59', -1], ['59', 40], ['59', 1.5], ['', 0]]) {
    assert.equal(getArchiveMovieDownloadUrl(id, episode), '');
  }
});


test('private download URL can select a nested Archive episode filename without exposing the Archive host', () => {
  const result = new URL(getArchiveMovieDownloadUrl('59', 0, 'Season 1/episode 02.ia.mp4'));
  assert.equal(result.searchParams.get('id'), '59');
  assert.equal(result.searchParams.get('episode'), '0');
  assert.equal(result.searchParams.get('file'), 'Season 1/episode 02.ia.mp4');
  assert.equal(result.hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(result.searchParams.has('url'), false);
});

test('private download URL rejects path traversal and non-video filenames', () => {
  assert.equal(getArchiveMovieDownloadUrl('59', 0, '../private.mp4'), '');
  assert.equal(getArchiveMovieDownloadUrl('59', 0, 'Season 1/../../private.mp4'), '');
  assert.equal(getArchiveMovieDownloadUrl('59', 0, 'movie.mkv'), '');
});

test('download instructions explain dual-audio downloads without the old caption', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /To download dual-audio movies, click DOWNLOAD VIDEO\./);
  assert.doesNotMatch(app, /Your video download will start automatically\./);
  assert.doesNotMatch(app, /A secure ReelBox download page will open in a new tab/);
});

test('player streams MP4 through signed Worker URLs and keeps downloads on the private Worker route', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /<source src=\{activeVideoSource\.url\} type="video\/mp4" \/>/);
  assert.doesNotMatch(app, /getArchiveStreamUrl\(activeVideoSource\.url\)/);
  assert.doesNotMatch(app, /getArchiveMovieDirectDownloadUrl\(selectedVideoLink, downloadFileName\)/);
  assert.match(app, /fetch\('\/api\/movies\?action=media-urls'/);
  assert.match(app, /streamSources/);
  assert.match(app, /const downloadEndpoint = activeSignedMedia\?\.downloadUrl \|\| ''/);
  assert.match(app, /href=\{downloadEndpoint \|\| undefined\}/);
  assert.doesNotMatch(app, /downloadPageUrl|download\.html/);
  assert.doesNotMatch(app, /target="_blank"/);
  assert.doesNotMatch(app, /href=\{selectedVideoLink\}/);
  assert.doesNotMatch(app, /href=\{selected\.movie_link\}/);
  assert.doesNotMatch(app, /href=\{activeVideoSource\.url\}/);
});


test('Archive MP4 playback uses native progressive buffering and first-frame failover', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /<video className="player-video" ref=\{videoRef\} key=\{activeVideoSource\.url\} controls autoPlay playsInline preload=\{/);
  assert.match(app, /navigator\.connection\?\.saveData/);
  assert.match(app, /onCanPlay=\{\(\) => setLoadedSourceKey\(activeSourceKey\)\}/);
  assert.match(app, /onPlaying=\{event => \{/);
  assert.match(app, /reelboxStarted/);
  assert.match(app, /clearBufferWait\(\);\s*setLoadedSourceKey\(activeSourceKey\);/);
  assert.match(app, /\}, 8_000\);/);
  assert.match(app, /getArchiveFastStartAlternative\(metadata\.files, fileName\)/);
  assert.match(app, /<source src=\{activeVideoSource\.url\} type="video\/mp4" \/>/);
  assert.doesNotMatch(app, /getArchiveStreamUrl\(activeVideoSource\.url\)/);
});


test('starts playback on the first decoded frame and retries sustained buffer stalls', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /onLoadedData=\{event => \{/);
  assert.match(app, /const playAttempt = video\.play\(\)/);
  assert.match(app, /onWaiting=\{handleBufferWait\}/);
  assert.match(app, /onStalled=\{handleBufferWait\}/);
  assert.match(app, /\}, 5000\);/);
  assert.match(app, /getFailoverResumeTime\(video\.currentTime, video\.duration\)/);
  assert.match(app, /current\.index \+ 1 < current\.sources\.length/);
  assert.match(app, /if \(!video\.isConnected \|\| !shouldRecoverFromBufferWait\(\{ seeking: video\.seeking, paused: video\.paused, readyState: video\.readyState, started: Boolean\(video\.dataset\.reelboxStarted\) \}\)\) return/);
  assert.match(app, /onSeeking=\{event => \{/);
  assert.match(app, /onSeeked=\{event => \{/);
});

test('shows short bold dual-audio download guidance with professional spacing', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../index.css', import.meta.url), 'utf8');
  assert.match(app, /<strong className="download-instructions">To download dual-audio movies, click DOWNLOAD VIDEO\.<\/strong>/);
  assert.doesNotMatch(app, /Your video download will start automatically\./);
  assert.match(css, /\.player-info \.download-action\{\s*gap:18px/);
  assert.match(css, /\.player-info \.download-instructions\{[\s\S]*?font:800 13px/);
});


test('MP4 playback uses only direct Archive mirrors and Archive embed, never a Worker', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  const playback = await readFile(new URL('./archivePlayback.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /buildArchiveWorkerFallback/);
  assert.equal(playback.includes('workers.dev'), false);
  assert.doesNotMatch(playback, /server: ['"]WORKER/);
  assert.match(app, /getStartupFallbackPlan/);
  assert.match(app, /status: 'fallback'/);
  assert.match(app, /archivePlayerUrl/);
});

test('autoplay rejection shows a user-initiated play control instead of a silent black player', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../index.css', import.meta.url), 'utf8');
  assert.match(app, /error\?\.name === 'NotAllowedError'/);
  assert.match(app, /setManualPlayRequired\(true\)/);
  assert.match(app, /className="player-manual-play"/);
  assert.match(app, /className="player-retry-button"/);
  assert.match(css, /\.player-manual-play\{/);
  assert.match(css, /\.player-retry-button\{/);
});


test('signed MP4 modal keeps native video mounted through initial load and seeking', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /<video className="player-video" ref=\{videoRef\} key=\{activeVideoSource\.url\}/);
  assert.match(app, /onSeeking=\{event => \{[\s\S]*?clearBufferWait\(\);[\s\S]*?reelboxSeeking/);
  assert.match(app, /onSeeked=\{event => \{[\s\S]*?clearBufferWait\(\);/);
  assert.match(app, /setPlayback\(current => current\.index \+ 1 < current\.sources\.length[\s\S]*?: current\);/);
  assert.match(app, /shouldRenderArchiveEmbed\(\[\.\.\.failedSourceKeys, activeSourceKey\], current\.sources\.length\)/);
  assert.match(app, /onError=\{event => \{/);
  assert.doesNotMatch(app, /onWaiting=\{[^}]*setPlayback/);
  assert.doesNotMatch(app, /onStalled=\{[^}]*status: 'fallback'/);
});

test('metadata discovery failure does not select the Archive iframe fallback', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /: \{ status: 'error', sources: \[\], index: 0 \}/);
  assert.doesNotMatch(app, /: \{ status: 'fallback', sources: \[\], index: 0 \}/);
});

test('direct Archive download MP4 remains a native playback candidate after D1/D2', async () => {
  const playback = await readFile(new URL('./archivePlayback.js', import.meta.url), 'utf8');
  assert.match(playback, /server: 'ARCHIVE', fileName, url: archiveDownloadUrl\(identifier, fileName\)/);
});
