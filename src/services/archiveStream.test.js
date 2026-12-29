[stdout cut: the last 4000 of 5479 bytes]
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


test('prefers direct Archive CDN normally and cached Worker first on constrained connections', async () => {
  const { addArchiveStreamProxyFallbacks } = await import('./archiveStream.js');
  const direct = { server: 'D1', fileName: 'film.ia.mp4', url: 'https://ia801.us.archive.org/12/items/id/film.ia.mp4' };
  const normal = addArchiveStreamProxyFallbacks([direct], false);
  const slow = addArchiveStreamProxyFallbacks([direct], true);
  assert.equal(normal[0].url, direct.url);
  assert.equal(new URL(normal[1].url).hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(new URL(slow[0].url).hostname, 'archive-movie-proxy.2aliishhfaq.workers.dev');
  assert.equal(slow[1].url, direct.url);
});


test('uses the Worker attachment response only for explicit downloads while MP4 playback stays CDN-first', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /getArchiveDownloadProxyUrl/);
  assert.match(app, /const downloadTargetUrl = getArchiveDownloadProxyUrl\(/);
  assert.match(app, /const downloadUrl = getArchiveDirectDownloadUrl\(/);
  assert.match(app, /addArchiveStreamProxyFallbacks/);
  assert.doesNotMatch(app, /downloadTargetUrl[^\\n]*target="_blank"/);
});