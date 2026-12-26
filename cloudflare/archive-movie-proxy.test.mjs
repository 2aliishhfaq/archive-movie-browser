import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './archive-movie-proxy.js';

const FIRST_CHUNK = 1 * 1024 * 1024;
const CHUNK = 8 * 1024 * 1024;
const TOTAL = FIRST_CHUNK + CHUNK * 2 + 100;
const ARCHIVE_URL = 'https://archive.org/download/test-film/film.ia.mp4';
const PROXY_URL = 'https://archive-movie-proxy.2aliishhfaq.workers.dev/stream?url=' + encodeURIComponent(ARCHIVE_URL);

function makeBytes(start, length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (start + i) % 251;
  return bytes;
}

function setup({ ignoreRange = false, failFirstBlock = false, failCachePutStart = null, totalBytes = TOTAL } = {}) {
  const entries = new Map();
  const upstreamCalls = [];
  globalThis.caches = { default: {
    async match(key) {
      const response = entries.get(key.url);
      return response ? response.clone() : undefined;
    },
    put(key, response) {
      const start = Number(new URL(key.url).searchParams.get('start'));
      if (start === failCachePutStart) throw new Error('simulated synchronous Cache API failure');
      return response.arrayBuffer().then(bytes => {
        entries.set(key.url, new Response(bytes, { status: 200, headers: response.headers }));
      });
    }
  } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const requestUrl = String(input);
    const headers = new Headers(init.headers || {});
    const rangeHeader = headers.get('Range');
    upstreamCalls.push({ url: requestUrl, method: init.method || 'GET', range: rangeHeader });
    if (failFirstBlock && upstreamCalls.length === 1) return new Response('temporary upstream failure', { status: 502 });
    if (init.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'Content-Length': String(totalBytes), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' } });
    }
    if (ignoreRange) {
      return new Response(makeBytes(0, TOTAL), { status: 200, headers: { 'Content-Length': String(totalBytes), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' } });
    }
    if (rangeHeader && rangeHeader.includes(',')) {
      return new Response('multipart-range', { status: 206, headers: { 'Content-Type': 'multipart/byteranges; boundary=test', 'Content-Range': 'bytes 0-10/' + TOTAL, 'Accept-Ranges': 'bytes' } });
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader || '');
    assert.ok(match, 'worker must forward an aligned byte range to Archive.org');
    const start = Number(match[1]);
    const end = Math.min(match[2] === '' ? totalBytes - 1 : Number(match[2]), totalBytes - 1);
    if (start >= totalBytes) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + totalBytes } });
    const length = end - start + 1;
    let body;
    if (rangeHeader?.endsWith('-') && totalBytes > 64 * 1024 * 1024) {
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
    }
    return new Response(body, { status: 206, headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(length),
      'Content-Range': 'bytes ' + start + '-' + end + '/' + totalBytes,
      'Accept-Ranges': 'bytes',
      ETag: '"fmp4-test-v1"'
    } });
  };
  const cacheWrites = [];
  const ctx = { waitUntil(promise) { cacheWrites.push(promise); } };
  async function request(range, method = 'GET') {
    const headers = range ? { Range: range } : {};
    const allow = { async limit() { return { success: true }; } };
    return worker.fetch(new Request(PROXY_URL, { method, headers }), {
      STREAM_LIMITER: allow,
      HLS_LIMITER: allow,
      CATALOG_LIMITER: allow
    }, ctx);
  }
  async function flushCache() { await Promise.all(cacheWrites); }
  function restore() { globalThis.fetch = originalFetch; delete globalThis.caches; }
  return { request, upstreamCalls, entries, flushCache, restore };
}

test('retries one transient cache-block 502 and still serves the exact requested range', async () => {
  const env = setup({ failFirstBlock: true });
  try {
    const response = await env.request('bytes=200-239');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 200-239/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(200, 40));
    assert.equal(env.upstreamCalls.length, 2, 'one transient origin failure should trigger exactly one retry');
  } finally { env.restore(); }
});

test('caches a bounded non-zero MP4 seek inside the 1 MiB first block', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=12-31');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 12-31/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '20');
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('X-Range-Chunk-Bytes'), String(CHUNK));
    assert.equal(response.headers.get('X-Range-First-Chunk-Bytes'), String(FIRST_CHUNK));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(12, 20));
    await env.flushCache();
    assert.equal(env.upstreamCalls.length, 1);
    assert.equal(env.upstreamCalls[0].range, 'bytes=0-' + (FIRST_CHUNK - 1));
    assert.equal(env.entries.size, 1);
  } finally { env.restore(); }
});

test('serves a second seek inside the 1 MiB startup block from edge cache', async () => {
  const env = setup();
  try {
    const first = await env.request('bytes=100-119');
    await first.arrayBuffer();
    await env.flushCache();
    const second = await env.request('bytes=5000-5024');
    assert.equal(second.status, 206);
    assert.equal(second.headers.get('X-Range-Cache'), 'HIT');
    assert.deepEqual(new Uint8Array(await second.arrayBuffer()), makeBytes(5000, 25));
    assert.equal(env.upstreamCalls.length, 1);
  } finally { env.restore(); }
});

test('deduplicates simultaneous misses for the same first MP4 block inside one Worker isolate', async () => {
  const env = setup();
  try {
    const [first, second] = await Promise.all([
      env.request('bytes=64-127'),
      env.request('bytes=128-191')
    ]);
    assert.equal(first.status, 206);
    assert.equal(second.status, 206);
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), makeBytes(64, 64));
    assert.deepEqual(new Uint8Array(await second.arrayBuffer()), makeBytes(128, 64));
    assert.equal(env.upstreamCalls.length, 1, 'same-block concurrent requests must share one Archive.org fetch');
    assert.equal(env.upstreamCalls[0].range, 'bytes=0-' + (FIRST_CHUNK - 1));
  } finally { env.restore(); }
});

test('uses aligned 8 MiB blocks after the 1 MiB startup block', async () => {
  const env = setup();
  try {
    const start = FIRST_CHUNK + 1234;
    const response = await env.request('bytes=' + start + '-' + (start + 31));
    assert.equal(response.status, 206);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(start, 32));
    assert.equal(env.upstreamCalls[0].range, 'bytes=' + FIRST_CHUNK + '-' + (FIRST_CHUNK + CHUNK - 1));
  } finally { env.restore(); }
});

test('streams a range crossing the startup boundary into the first 8 MiB chunk', async () => {
  const env = setup();
  try {
    const start = FIRST_CHUNK - 4;
    const end = FIRST_CHUNK + 5;
    const response = await env.request('bytes=' + start + '-' + end);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes ' + start + '-' + end + '/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '10');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(start, 10));
    await env.flushCache();
    assert.deepEqual(env.upstreamCalls.map(call => call.range), [
      'bytes=0-' + (FIRST_CHUNK - 1),
      'bytes=' + FIRST_CHUNK + '-' + (FIRST_CHUNK + CHUNK - 1)
    ]);
    const cachedRepeat = await env.request('bytes=' + start + '-' + end);
    assert.equal(cachedRepeat.status, 206);
    assert.equal(cachedRepeat.headers.get('X-Range-Cache'), 'HIT');
    assert.deepEqual(new Uint8Array(await cachedRepeat.arrayBuffer()), makeBytes(start, 10));
    assert.equal(env.upstreamCalls.length, 2, 'both aligned chunks should be reused from cache on repeat seek');
  } finally { env.restore(); }
});



test('streams a bounded Range starting at byte zero without prefetching the 1 MiB cache block', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=0-99');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-99/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '100');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(0, 100));
    assert.deepEqual(env.upstreamCalls.map(call => call.range), ['bytes=0-99']);
    await env.flushCache();
    assert.equal(env.entries.size, 0);
  } finally { env.restore(); }
});

test('passes open-ended MP4 playback ranges straight through without buffering the 1 MiB cache block', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=0-');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-' + (TOTAL - 1) + '/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('X-Stream-Proxy'), 'archive-range');
    const body = new Uint8Array(await response.arrayBuffer());
    assert.equal(body.byteLength, TOTAL);
    assert.deepEqual(body.slice(0, 32), makeBytes(0, 32));
    assert.deepEqual(body.slice(-32), makeBytes(TOTAL - 32, 32));
    assert.deepEqual(env.upstreamCalls.map(call => call.range), ['bytes=0-']);
    await env.flushCache();
    assert.equal(env.entries.size, 0, 'open-ended media streams bypass whole-block prefetch/cache');
  } finally { env.restore(); }
});

test('keeps streaming verified bytes when a later edge-cache write throws synchronously', async () => {
  const originalFixedLengthStream = globalThis.FixedLengthStream;
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(expectedBytes) {
      let actualBytes = 0;
      super({
        transform(chunk, controller) {
          actualBytes += chunk.byteLength;
          if (actualBytes > expectedBytes) throw new RangeError('too many bytes');
          controller.enqueue(chunk);
        },
        flush() {
          if (actualBytes !== expectedBytes) throw new RangeError('too few bytes');
        }
      });
    }
  };
  const env = setup({ failCachePutStart: FIRST_CHUNK });
  try {
    const start = FIRST_CHUNK - 4;
    const end = FIRST_CHUNK + CHUNK + 15;
    const response = await env.request('bytes=' + start + '-' + end);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes ' + start + '-' + end + '/' + TOTAL);
    const body = new Uint8Array(await response.arrayBuffer());
    assert.equal(body.byteLength, end - start + 1);
    assert.deepEqual(body, makeBytes(start, end - start + 1));
    await env.flushCache();
    assert.deepEqual(env.upstreamCalls.map(call => call.range), [
      'bytes=0-' + (FIRST_CHUNK - 1),
      'bytes=' + FIRST_CHUNK + '-' + (FIRST_CHUNK + CHUNK - 1),
      'bytes=' + (FIRST_CHUNK + CHUNK) + '-' + (FIRST_CHUNK + CHUNK * 2 - 1)
    ]);
  } finally {
    env.restore();
    if (originalFixedLengthStream === undefined) delete globalThis.FixedLengthStream;
    else globalThis.FixedLengthStream = originalFixedLengthStream;
  }
});


test('streams multi-gigabyte open-ended ranges directly with backpressure and one upstream Range request', async () => {
  const LARGE_TOTAL = 3 * 1024 * 1024 * 1024 + 123;
  const env = setup({ totalBytes: LARGE_TOTAL });
  try {
    const response = await env.request('bytes=0-');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-' + (LARGE_TOTAL - 1) + '/' + LARGE_TOTAL);
    assert.equal(response.headers.get('Content-Length'), String(LARGE_TOTAL));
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

test('passes through a full 200 when an upstream ignores Range rather than mislabelling it 206', async () => {
  const env = setup({ ignoreRange: true });
  try {
    const response = await env.request('bytes=10-19');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Range'), null);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(0, TOTAL));
  } finally { env.restore(); }
});

test('keeps multi-range requests on transparent upstream passthrough', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=0-10,20-30');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-10/' + TOTAL);
    assert.equal(env.upstreamCalls.length, 1);
    assert.equal(env.upstreamCalls[0].range, 'bytes=0-10,20-30');
  } finally { env.restore(); }
});


test('retries a response-header timeout once but leaves the returned media body unbounded', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, init = {}) => {
    calls += 1;
    if (calls === 1) {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      });
    }
    return new Response(new ReadableStream({
      start(controller) {
        setTimeout(() => { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); }, 25);
      }
    }), { status: 206, headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': '3',
      'Content-Range': 'bytes 0-2/10',
      'Accept-Ranges': 'bytes'
    } });
  };
  try {
    const { fetchArchiveResource } = await import('./archive-movie-proxy.js');
    const fetched = await fetchArchiveResource(ARCHIVE_URL, {
      method: 'GET',
      headers: { Range: 'bytes=0-' }
    }, { headerTimeoutMs: 5 });
    assert.equal(calls, 2, 'a stalled header response gets one bounded retry');
    assert.equal(fetched.response.status, 206);
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.deepEqual(new Uint8Array(await fetched.response.arrayBuffer()), new Uint8Array([1, 2, 3]));
  } finally { globalThis.fetch = originalFetch; }
});

test('forwards identity encoding and exact Range headers to Archive storage', async () => {
  const originalFetch = globalThis.fetch;
  let receivedHeaders;
  globalThis.fetch = async (_url, init = {}) => {
    receivedHeaders = new Headers(init.headers);
    return new Response(new Uint8Array([1]), { status: 206, headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': '1',
      'Content-Range': 'bytes 20-20/100',
      'Accept-Ranges': 'bytes'
    } });
  };
  try {
    const { fetchArchiveResource } = await import('./archive-movie-proxy.js');
    await fetchArchiveResource(ARCHIVE_URL, { headers: { Range: 'bytes=20-' } });
    assert.equal(receivedHeaders.get('Range'), 'bytes=20-');
    assert.equal(receivedHeaders.get('Accept-Encoding'), 'identity');
  } finally { globalThis.fetch = originalFetch; }
});


test('retries one transient Archive 503 for a normal streaming Range request', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let receivedRange = '';
  globalThis.fetch = async (_url, init = {}) => {
    calls += 1;
    receivedRange = new Headers(init.headers).get('Range');
    if (calls === 1) return new Response('origin temporarily unavailable', { status: 503 });
    return new Response(new Uint8Array([7, 8, 9]), { status: 206, headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': '3',
      'Content-Range': 'bytes 12-14/100',
      'Accept-Ranges': 'bytes'
    } });
  };
  try {
    const { fetchArchiveResource } = await import('./archive-movie-proxy.js');
    const fetched = await fetchArchiveResource(ARCHIVE_URL, { headers: { Range: 'bytes=12-' } });
    assert.equal(calls, 2);
    assert.equal(receivedRange, 'bytes=12-');
    assert.equal(fetched.response.status, 206);
  } finally { globalThis.fetch = originalFetch; }
});

test('forwards an unsatisfiable Range as 416 with Archive Content-Range intact', async () => {
  const env = setup();
  try {
    const response = await env.request('bytes=' + (TOTAL + 10) + '-');
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('Content-Range'), 'bytes */' + TOTAL);
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
  } finally { env.restore(); }
});
