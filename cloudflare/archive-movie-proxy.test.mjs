import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from './archive-movie-proxy.js';

const TOTAL = 16 * 1024 * 1024 + 100;
const ARCHIVE_URL = 'https://archive.org/download/test-film/film.ia.mp4';
const STORAGE_URL = 'https://ia800504.us.archive.org/12/items/test-film/film.ia.mp4';
const PROXY_URL = 'https://archive-movie-proxy.2aliishhfaq.workers.dev/stream?url=' + encodeURIComponent(ARCHIVE_URL);

function makeBytes(start, length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (start + i) % 251;
  return bytes;
}

function setup({ ignoreRange = false, redirect = false, failFirstStatus = 0, delayedBody = false, totalBytes = TOTAL, rateLimitSuccess = true } = {}) {
  const upstreamCalls = [];
  const originalFetch = globalThis.fetch;
  let bodyFinished = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = new Headers(init.headers || {});
    const range = headers.get('Range');
    upstreamCalls.push({ url: url.toString(), method: init.method || 'GET', range, acceptEncoding: headers.get('Accept-Encoding') });

    if (redirect && url.hostname === 'archive.org') {
      return new Response(null, { status: 302, headers: { Location: STORAGE_URL } });
    }
    if (failFirstStatus && upstreamCalls.length === 1) {
      return new Response('temporary origin failure', { status: failFirstStatus, headers: { 'Retry-After': '1' } });
    }
    if (init.method === 'HEAD') {
      return new Response(null, { status: 200, headers: {
        'Content-Length': String(totalBytes), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4'
      } });
    }
    if (ignoreRange) {
      return new Response(makeBytes(0, 128), { status: 200, headers: {
        'Content-Length': String(totalBytes), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4'
      } });
    }
    if (range && range.includes(',')) {
      return new Response('multipart-range', { status: 206, headers: {
        'Content-Type': 'multipart/byteranges; boundary=test', 'Accept-Ranges': 'bytes'
      } });
    }

    const match = /^bytes=(\d+)-(\d*)$/.exec(range || '');
    assert.ok(match, 'the Worker must forward the browser Range unchanged');
    const start = Number(match[1]);
    const end = Math.min(match[2] === '' ? totalBytes - 1 : Number(match[2]), totalBytes - 1);
    if (start >= totalBytes) {
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + totalBytes } });
    }
    const length = end - start + 1;
    let body;
    if (delayedBody) {
      body = new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(makeBytes(start, length));
            controller.close();
            bodyFinished = true;
          }, 250);
        }
      });
    } else if (totalBytes > 64 * 1024 * 1024 && range.endsWith('-')) {
      let cursor = start;
      body = new ReadableStream({
        pull(controller) {
          if (cursor > end) { controller.close(); return; }
          const count = Math.min(64 * 1024, end - cursor + 1);
          controller.enqueue(makeBytes(cursor, count));
          cursor += count;
        }
      });
    } else {
      body = makeBytes(start, length);
      bodyFinished = true;
    }
    return new Response(body, { status: 206, headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(length),
      'Content-Range': 'bytes ' + start + '-' + end + '/' + totalBytes,
      'Accept-Ranges': 'bytes',
      ETag: '"fmp4-test-v2"'
    } });
  };

  const allow = { async limit() { return { success: rateLimitSuccess }; } };
  const ctx = { waitUntil() {} };
  async function request(range, method = 'GET', query = {}) {
    const headers = range ? { Range: range } : {};
    const requestUrl = new URL(PROXY_URL);
    const streamKey = query.streamKey;
    for (const [key, value] of Object.entries(query)) {
      if (key !== 'streamKey') requestUrl.searchParams.set(key, value);
    }
    if (streamKey) requestUrl.pathname = '/stream/' + streamKey;
    return worker.fetch(new Request(requestUrl, { method, headers }), {
      STREAM_LIMITER: allow,
      CATALOG_LIMITER: allow
    }, ctx);
  }
  function restore() { globalThis.fetch = originalFetch; }
  return { request, upstreamCalls, restore, get bodyFinished() { return bodyFinished; } };
}

test('streams a bounded seek immediately instead of prefetching an aligned 8 MiB block', async () => {
  const env = setup({ delayedBody: true });
  try {
    const response = await env.request('bytes=1234567-1234666');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 1234567-1234666/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '100');
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.match(response.headers.get('Access-Control-Expose-Headers') || '', /Content-Range/);
    assert.match(response.headers.get('Access-Control-Expose-Headers') || '', /Content-Length/);
    assert.match(response.headers.get('Access-Control-Expose-Headers') || '', /Accept-Ranges/);
    assert.equal(response.headers.get('X-Stream-Proxy'), 'archive-range');
    assert.equal(env.bodyFinished, false, 'response headers must be returned before the media body finishes');
    assert.equal(env.upstreamCalls.length, 1);
    assert.equal(env.upstreamCalls[0].range, 'bytes=1234567-1234666');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(1234567, 100));
    assert.equal(env.bodyFinished, true);
  } finally { env.restore(); }
});

test('passes open-ended startup and seek ranges directly to Archive with backpressure', async () => {
  const env = setup({ totalBytes: 3 * 1024 * 1024 * 1024 + 123 });
  try {
    const response = await env.request('bytes=0-');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-' + (3 * 1024 * 1024 * 1024 + 122) + '/' + (3 * 1024 * 1024 * 1024 + 123));
    assert.equal(response.headers.get('Content-Length'), String(3 * 1024 * 1024 * 1024 + 123));
    const reader = response.body.getReader();
    let received = 0;
    while (received < 2 * 1024 * 1024) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += chunk.value.byteLength;
    }
    assert.ok(received >= 2 * 1024 * 1024);
    await reader.cancel();
    assert.deepEqual(env.upstreamCalls.map(call => call.range), ['bytes=0-']);
  } finally { env.restore(); }
});

test('preserves exact Range and identity encoding across Archive storage redirects', async () => {
  const env = setup({ redirect: true });
  try {
    const response = await env.request('bytes=20-39');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 20-39/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(20, 20));
    assert.equal(env.upstreamCalls.length, 2);
    assert.deepEqual(env.upstreamCalls.map(call => call.range), ['bytes=20-39', 'bytes=20-39']);
    assert.equal(env.upstreamCalls[1].acceptEncoding, 'identity');
  } finally { env.restore(); }
});

test('retries a transient Archive 429 with short backoff and preserves Range', async () => {
  const env = setup({ failFirstStatus: 429 });
  try {
    const response = await env.request('bytes=200-249');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 200-249/' + TOTAL);
    assert.equal(env.upstreamCalls.length, 2);
    assert.deepEqual(env.upstreamCalls.map(call => call.range), ['bytes=200-249', 'bytes=200-249']);
  } finally { env.restore(); }
});

test('forwards a transient 503 retry without changing the requested range', async () => {
  const env = setup({ failFirstStatus: 503 });
  try {
    const response = await env.request('bytes=100-149');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 100-149/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(100, 50));
    assert.equal(env.upstreamCalls.length, 2);
    assert.deepEqual(env.upstreamCalls.map(call => call.range), ['bytes=100-149', 'bytes=100-149']);
  } finally { env.restore(); }
});

test('passes through a full 200 when Archive ignores Range rather than fabricating a 206', async () => {
  const env = setup({ ignoreRange: true });
  try {
    const response = await env.request('bytes=10-19');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Range'), null);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(0, 128));
  } finally { env.restore(); }
});

test('passes unsatisfiable ranges through as 416 with Content-Range and Accept-Ranges', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=' + (TOTAL + 10) + '-');
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('Content-Range'), 'bytes */' + TOTAL);
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
  } finally { env.restore(); }
});

test('keeps multi-range requests on transparent upstream passthrough', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=0-10,20-30');
    assert.equal(response.status, 206);
    assert.match(response.headers.get('Content-Type'), /multipart\/byteranges/);
    assert.equal(env.upstreamCalls.length, 1);
    assert.equal(env.upstreamCalls[0].range, 'bytes=0-10,20-30');
  } finally { env.restore(); }
});

test('HEAD returns metadata without a body', async () => {
  const env = setup();
  try {
    const response = await env.request(null, 'HEAD');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(await response.text(), '');
  } finally { env.restore(); }
});

test('rejects non-Archive hosts before making an upstream request', async () => {
  const env = setup();
  try {
    const url = new URL(PROXY_URL);
    url.searchParams.set('url', 'https://example.com/video.mp4');
    const response = await worker.fetch(new Request(url), {
      STREAM_LIMITER: { async limit() { return { success: true }; } }
    }, {});
    assert.equal(response.status, 403);
    assert.equal(env.upstreamCalls.length, 0);
  } finally { env.restore(); }
});

test('allows R2 URLs only on explicit attachment downloads and preserves byte ranges', async () => {
  const env = setup();
  try {
    const target = 'https://pub-a765a50597e84f049b403bb2b72307e5.r2.dev/d49ac3216175009e32ff86e89964819d/The.Odyssey.2026.720p.BluRay.English.Hindi.MSubs.MoviesMod.tw.mkv';
    const deniedUrl = new URL(PROXY_URL);
    deniedUrl.searchParams.set('url', target);
    const denied = await worker.fetch(new Request(deniedUrl), { STREAM_LIMITER: { async limit() { return { success: true }; } } }, {});
    assert.equal(denied.status, 403);
    const downloadUrl = new URL(PROXY_URL);
    downloadUrl.searchParams.set('url', target);
    downloadUrl.searchParams.set('download', '1');
    downloadUrl.searchParams.set('filename', 'The.Odyssey.2026.mkv');
    const response = await worker.fetch(new Request(downloadUrl, { headers: { Range: 'bytes=100-149' } }), {
      STREAM_LIMITER: { async limit() { return { success: true }; } }
    }, {});
    assert.equal(response.status, 206);
    assert.match(response.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(response.headers.get('Content-Range'), 'bytes 100-149/' + TOTAL);
    assert.equal(env.upstreamCalls.at(-1).range, 'bytes=100-149');
  } finally { env.restore(); }
});

test('rate-limits stream requests before contacting Archive', async () => {
  const env = setup({ rateLimitSuccess: false });
  try {
    const response = await env.request('bytes=0-99');
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), '60');
    assert.equal(env.upstreamCalls.length, 0);
  } finally { env.restore(); }
});

test('OPTIONS returns CORS headers without an Archive subrequest', async () => {
  const env = setup();
  try {
    const response = await worker.fetch(new Request(PROXY_URL, { method: 'OPTIONS' }), {}, {});
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.match(response.headers.get('Access-Control-Allow-Headers'), /Range/);
    assert.equal(env.upstreamCalls.length, 0);
  } finally { env.restore(); }
});


test('accepts reference-repo base64url stream keys while enforcing Archive host allowlist', async () => {
  const env = setup();
  try {
    const key = Buffer.from(JSON.stringify({
      directUrl: ARCHIVE_URL,
      referer: 'https://archive.org'
    })).toString('base64url');
    const response = await env.request('bytes=50-74', 'GET', { streamKey: key });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 50-74/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(50, 25));
    assert.equal(env.upstreamCalls[0].range, 'bytes=50-74');

    const invalidKey = Buffer.from(JSON.stringify({
      directUrl: 'https://example.com/video.mp4',
      referer: 'https://example.com'
    })).toString('base64url');
    const rejected = await env.request('bytes=0-9', 'GET', { streamKey: invalidKey });
    assert.equal(rejected.status, 400);
    assert.equal(env.upstreamCalls.length, 1);
  } finally { env.restore(); }
});

test('explicit download requests force an attachment filename and remain range-compatible', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=100-149', 'GET', {
      download: '1',
      filename: 'ReelBox Movie'
    });
    assert.equal(response.status, 206);
    assert.match(response.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.ok((response.headers.get('Content-Disposition') || '').includes('filename="ReelBox Movie.mp4"'));
    assert.ok((response.headers.get('Content-Disposition') || '').includes("filename*=UTF-8''ReelBox%20Movie.mp4"));
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(env.upstreamCalls[0].range, 'bytes=100-149');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(100, 50));
  } finally { env.restore(); }
});


test('Worker cache is disabled so Cloudflare preserves incoming Range headers for streaming', async () => {
  const config = JSON.parse(await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.cache.enabled, false);
  assert.deepEqual(config.previews, {});
  assert.equal(config.ratelimits.find(binding => binding.name === 'STREAM_LIMITER').simple.limit, 300);
});
