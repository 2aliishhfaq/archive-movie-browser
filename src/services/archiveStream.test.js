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



test('builds Worker attachment URLs for approved R2 media while preserving direct playback URLs', async () => {
  const source = 'https://pub-a765a50597e84f049b403bb2b72307e5.r2.dev/d49ac3216175009e32ff86e89964819d/The.Odyssey.2026.720p.BluRay.English.Hindi.MSubs.MoviesMod.tw.mkv';
  const { isR2VideoUrl, addArchiveStreamProxyFallbacks } = await import('./archiveStream.js');
  assert.equal(isR2VideoUrl(source), true);
  assert.deepEqual(addArchiveStreamProxyFallbacks([{ url: source, server: 'R2' }]), [{ url: source, server: 'R2-DIRECT' }]);
  const proxy = new URL(getArchiveDownloadProxyUrl(source, 'The.Odyssey.2026.mkv'));
  assert.equal(proxy.origin, ARCHIVE_STREAM_PROXY);
  assert.equal(proxy.searchParams.get('url'), source);
  assert.equal(proxy.searchParams.get('download'), '1');
  assert.equal(proxy.searchParams.get('filename'), 'The.Odyssey.2026.mkv');
  assert.equal(isR2VideoUrl('https://r2.dev/video.mkv'), false);
  assert.equal(isR2VideoUrl('http://bucket.r2.dev/video.mkv'), false);
  assert.equal(getArchiveDownloadProxyUrl('https://bucket.r2.dev/video.txt'), null);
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


test('routes MP4 playback through Cloudflare Worker without direct CDN bypass', async () => {
  const { addArchiveStreamProxyFallbacks } = await import('./archiveStream.js');
  const direct = { server: 'D1', fileName: 'film.ia.mp4', url: 'https://ia801.us.archive.org/12/items/id/film.ia.mp4' };
  const ordered = addArchiveStreamProxyFallbacks([direct]);
  assert.equal(new URL(ordered[0].url).hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(ordered[0].server, 'CLOUDFLARE-WORKER');
  assert.equal(ordered.length, 1);
  assert.notEqual(ordered[0].url, direct.url);
  const nonArchive = { server: 'OTHER', url: 'https://example.com/video.mp4' };
  assert.deepEqual(addArchiveStreamProxyFallbacks([nonArchive]), []);
});


test('keeps downloads on Worker and removes HLS/iframe playback branches', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /getArchiveDownloadProxyUrl/);
  assert.match(app, /const downloadTargetUrl = getArchiveDownloadProxyUrl\(/);
  assert.match(app, /const downloadUrl = getArchiveDirectDownloadUrl\(/);
  assert.match(app, /addArchiveStreamProxyFallbacks/);
  assert.doesNotMatch(app, /downloadTargetUrl[^\\n]*target="_blank"/);
  assert.doesNotMatch(app, /HlsVideoPlayer|hls\\.js|<iframe[^>]+fallback player/i);
});
