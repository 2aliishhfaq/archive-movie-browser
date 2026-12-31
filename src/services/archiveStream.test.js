import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ARCHIVE_STREAM_PROXY, FMP4_INITIAL_RANGE_CHUNK_BYTES, FMP4_RANGE_CHUNK_BYTES, getFmp4RangeChunkBytes, getArchiveStreamUrl, getArchiveDownloadProxyUrl, isFmp4FileName } from './archiveStream.js';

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
  assert.equal(result.pathname, '/stream');
  assert.equal(result.searchParams.get('url'), source);
  assert.equal(result.searchParams.get('download'), '1');
  assert.equal(result.searchParams.get('filename'), 'feature.ia.mp4');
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
  assert.equal(JSON.parse(Buffer.from(new URL(ordered[2].url).pathname.split('/').pop(), 'base64url').toString('utf8')).directUrl, direct.url);
  assert.equal(ordered.length, 3, 'one Worker fallback is enough for the exact file');
  const nonArchive = { server: 'OTHER', url: 'https://example.com/video.mp4' };
  assert.deepEqual(addArchiveStreamProxyFallbacks([nonArchive]), [nonArchive]);
});



test('creates only one Worker fallback when an item exposes several direct storage URLs', async () => {
  const { addArchiveStreamProxyFallbacks } = await import('./archiveStream.js');
  const sources = [
    { server: 'D1', fileName: 'feature.mp4', url: 'https://ia801.us.archive.org/12/items/id/feature.mp4' },
    { server: 'D2', fileName: 'feature.mp4', url: 'https://ia802.us.archive.org/12/items/id/feature.mp4' },
    { server: 'ARCHIVE', fileName: 'feature.mp4', url: 'https://archive.org/download/id/feature.mp4' },
  ];
  const ordered = addArchiveStreamProxyFallbacks(sources);
  assert.deepEqual(ordered.slice(0, 3), sources);
  assert.equal(ordered.length, 4);
  assert.equal(ordered[3].server, 'CLOUDFLARE-WORKER');
  assert.equal(JSON.parse(Buffer.from(new URL(ordered[3].url).pathname.split('/').pop(), 'base64url').toString('utf8')).directUrl, sources[0].url);
});

test('uses native HTML5 playback with Archive-direct and Worker fallback; downloads use the attachment Worker', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /const downloadTargetUrl = downloadUrl\s*\?\s*'https:\/\/reelbox-video-download\.2aliishhfaq\.workers\.dev\//);
  assert.match(app, /window\.location\.assign\(downloadTargetUrl\)/);
  assert.match(app, /const downloadUrl = getArchiveDirectDownloadUrl\(/);
  assert.match(app, /addArchiveStreamProxyFallbacks/);
  assert.ok(app.includes("<video key={'html5:'"));
  assert.ok(app.includes('onError={() => advanceStreamSource(activeVideoSource.url)}'));
  assert.doesNotMatch(app, /MP4BoxPlayer/);
  assert.doesNotMatch(app, /downloadTargetUrl[^\\n]*target="_blank"/);
  assert.doesNotMatch(app, /HlsVideoPlayer|hls\\.js|<iframe[^>]+fallback player/i);
});
