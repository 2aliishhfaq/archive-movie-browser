import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { createFmp4CacheBlock } from './archive-movie-proxy.js';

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

function setup({ ignoreRange = false, failFirstBlock = false } = {}) {
  const entries = new Map();
  const upstreamCalls = [];
  let cacheBlockCalls = 0;
  globalThis.caches = { default: {
    async match(key) {
      const response = entries.get(key.url);
      return response ? response.clone() : undefined;
    },
    async put(key, response) {
      const bytes = await response.arrayBuffer();
      entries.set(key.url, new Response(bytes, { status: 200, headers: response.headers }));
    }
  } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const requestUrl = String(input);
    const headers = new Headers(init.headers || {});
    const rangeHeader = headers.get('Range');
    upstreamCalls.push({ url: requestUrl, method: init.method || 'GET', range: rangeHeader });
    if (init.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'Content-Length': String(TOTAL), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' } });
    }
    if (ignoreRange) {
      return new Response(makeBytes(0, TOTAL), { status: 200, headers: { 'Content-Length': String(TOTAL), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' } });
    }
    if (rangeHeader && rangeHeader.includes(',')) {
      return new Response('multipart-range', { status: 206, headers: { 'Content-Type': 'multipart/byteranges; boundary=test', 'Content-Range': 'bytes 0-10/' + TOTAL, 'Accept-Ranges': 'bytes' } });
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader || '');
    assert.ok(match, 'worker must forward an aligned byte range to Archive.org');
    const start = Number(match[1]);
    const end = Math.min(match[2] === '' ? TOTAL - 1 : Number(match[2]), TOTAL - 1);
    if (start >= TOTAL) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + TOTAL } });
    const bytes = makeBytes(start, end - start + 1);
    return new Response(bytes, { status: 206, headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(bytes.byteLength),
      'Content-Range': 'bytes ' + start + '-' + end + '/' + TOTAL,
      'Accept-Ranges': 'bytes',
      ETag: '"fmp4-test-v1"'
    } });
  };
  const cacheWrites = [];
  const ctx = {
    waitUntil(promise) { cacheWrites.push(promise); },
    exports: {
      Fmp4RangeCache: {
        async fetch(request) {
          cacheBlockCalls += 1;
          if (failFirstBlock && cacheBlockCalls === 1) return new Response('temporary upstream failure', { status: 502 });
          return createFmp4CacheBlock(request, ctx);
        }
      }
    }
  };
  async function request(range, method = 'GET') {
    const headers = range ? { Range: range } : {};
    return worker.fetch(new Request(PROXY_URL, { method, headers }), {}, ctx);
  }
  async function flushCache() { await Promise.all(cacheWrites); }
  function restore() { globalThis.fetch = originalFetch; delete globalThis.caches; }
  return { request, upstreamCalls, entries, flushCache, restore, get cacheBlockCalls() { return cacheBlockCalls; } };
}

test('retries one transient cache-block 502 and still serves the exact requested range', async () => {
  const env = setup({ failFirstBlock: true });
  try {
    const response = await env.request('bytes=200-239');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 200-239/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), makeBytes(200, 40));
    assert.equal(env.cacheBlockCalls, 2, 'one transient cache-block failure should trigger exactly one retry');
    assert.equal(env.upstreamCalls.length, 1, 'retry must not issue duplicate origin requests when first failure is transient');
  } finally { env.restore(); }
});

test('returns exact 206 bytes while caching the 1 MiB startup MP4 block', async () => {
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

test('streams an open-ended browser range as a truthful full 206 while fetching only aligned 8 MiB blocks', async () => {
  const originalFixedLengthStream = globalThis.FixedLengthStream;
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(expectedBytes) {
      let actualBytes = 0;
      super({
        transform(chunk, controller) {
          actualBytes += chunk.byteLength;
          if (actualBytes > expectedBytes) throw new RangeError('FixedLengthStream received too many bytes');
          controller.enqueue(chunk);
        },
        flush() {
          if (actualBytes !== expectedBytes) throw new RangeError('FixedLengthStream received too few bytes');
        }
      });
    }
  };
  const env = setup();
  try {
    const response = await env.request('bytes=0-');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-' + (TOTAL - 1) + '/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    const body = new Uint8Array(await response.arrayBuffer());
    assert.equal(body.byteLength, TOTAL);
    assert.deepEqual(body.slice(0, 32), makeBytes(0, 32));
    assert.deepEqual(body.slice(FIRST_CHUNK - 16, FIRST_CHUNK + 16), makeBytes(FIRST_CHUNK - 16, 32));
    assert.deepEqual(body.slice(-32), makeBytes(TOTAL - 32, 32));
    await env.flushCache();
    assert.deepEqual(env.upstreamCalls.map(call => call.range), [
      'bytes=0-' + (FIRST_CHUNK - 1),
      'bytes=' + FIRST_CHUNK + '-' + (FIRST_CHUNK + CHUNK - 1),
      'bytes=' + (FIRST_CHUNK + CHUNK) + '-' + (FIRST_CHUNK + CHUNK * 2 - 1),
      'bytes=' + (FIRST_CHUNK + CHUNK * 2) + '-' + (FIRST_CHUNK + CHUNK * 3 - 1)
    ]);
  } finally {
    env.restore();
    if (originalFixedLengthStream === undefined) delete globalThis.FixedLengthStream;
    else globalThis.FixedLengthStream = originalFixedLengthStream;
  }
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
