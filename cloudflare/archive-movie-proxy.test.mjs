import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, createHash } from 'node:crypto';
import worker from './archive-movie-proxy.js';

const SECRET = 'worker-media-test-secret-long-enough-for-hmac-signing';
const APP_ORIGIN = 'https://reelboxe.vercel.app';
const WORKER_ORIGIN = 'https://archive-movie-proxy.2aliishhfaq.workers.dev';
const ARCHIVE_URL = 'https://archive.org/download/test-film/feature.ia.mp4';
const STORAGE_URL = 'https://ia903.us.archive.org/10/items/test-film/feature.ia.mp4';
const TOTAL = 1024;
const bytes = (start, length) => Uint8Array.from({ length }, (_, index) => (start + index) % 251);

function signedUrl(mode = 'stream', url = ARCHIVE_URL) {
  const payload = {
    v: 1,
    id: '59',
    url,
    name: 'Test Feature',
    mode,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  const iv = Buffer.alloc(12, 7);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(SECRET).digest(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const token = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
  const signature = createHmac('sha256', SECRET).update(token).digest('base64url');
  const result = new URL('/' + mode, WORKER_ORIGIN);
  result.searchParams.set('t', token);
  result.searchParams.set('s', signature);
  return result.toString();
}

function setup({
  originStatus = 206,
  lock = false,
  ignoreRange = false,
  badContentRange = false,
  mutateRedirectHeaders = false,
  omitGetContentLength = false,
  omitHeadContentLength = false,
} = {}) {
  const upstreamCalls = [];
  const cacheEntries = new Map();
  const pendingWrites = [];
  const originalFetch = globalThis.fetch;

  globalThis.caches = {
    default: {
      async match(key) {
        const url = new URL(key.url);
        if (url.pathname.includes('/__edge_cache/v8/app-lock/status')) {
          return Response.json({ locked: lock });
        }
        const cached = cacheEntries.get(key.url);
        return cached ? cached.clone() : undefined;
      },
      async put(key, response) {
        const body = await response.arrayBuffer();
        cacheEntries.set(key.url, new Response(body, { status: 200, headers: response.headers }));
      },
      async delete(key) {
        return cacheEntries.delete(key.url);
      },
    },
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = new Headers(init.headers || {});
    upstreamCalls.push({
      url: url.toString(),
      method: init.method || 'GET',
      range: headers.get('Range'),
      acceptEncoding: headers.get('Accept-Encoding'),
    });

    if (url.hostname === 'archive.org') {
      if (mutateRedirectHeaders && init.headers instanceof Headers) init.headers.delete('Range');
      return new Response(null, {
        status: 302,
        headers: { Location: STORAGE_URL },
      });
    }

    if (url.hostname === 'ia903.us.archive.org') {
      const range = headers.get('Range');
      if (originStatus === 429 || originStatus === 503) {
        return new Response('Archive temporarily unavailable', {
          status: originStatus,
          headers: { 'Retry-After': '15', 'Content-Type': 'text/plain' },
        });
      }
      if (init.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { ...(omitHeadContentLength ? {} : { 'Content-Length': String(TOTAL) }), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' },
        });
      }
      if (!range) {
        return new Response(bytes(0, TOTAL), {
          status: 200,
          headers: { ...(omitGetContentLength ? {} : { 'Content-Length': String(TOTAL) }), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' },
        });
      }
      if (ignoreRange) {
        return new Response(bytes(0, TOTAL), {
          status: 200,
          headers: { 'Content-Length': String(TOTAL), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' },
        });
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      assert.ok(match, 'Worker must forward a standard single byte range unchanged');
      const start = match[1] === '' ? Math.max(TOTAL - Number(match[2]), 0) : Number(match[1]);
      const end = Math.min(match[1] === '' || match[2] === '' ? TOTAL - 1 : Number(match[2]), TOTAL - 1);
      if (start >= TOTAL || end < start) {
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + TOTAL } });
      }
      const body = bytes(start, end - start + 1);
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(body.byteLength),
          'Content-Range': badContentRange
            ? 'bytes ' + (start + 1) + '-' + end + '/' + TOTAL
            : 'bytes ' + start + '-' + end + '/' + TOTAL,
          'Accept-Ranges': 'bytes',
          ETag: '"test-v1"',
        },
      });
    }
    throw new Error('Unexpected fetch destination ' + url.hostname);
  };

  const ctx = { waitUntil(promise) { pendingWrites.push(promise); } };
  const env = {
    MEDIA_HMAC_SECRET: SECRET,
    MEDIA_ALLOWED_ORIGINS: APP_ORIGIN,
    DOWNLOAD_MODE: 'proxy',
  };

  async function request(mode = 'stream', { range, method = 'GET', origin = APP_ORIGIN, url = signedUrl(mode), signatureOverride } = {}) {
    const target = new URL(url);
    if (signatureOverride) target.searchParams.set('s', signatureOverride);
    const headers = {};
    if (range) headers.Range = range;
    if (origin) headers.Origin = origin;
    return worker.fetch(new Request(target, { method, headers }), env, ctx);
  }

  async function flushCache() {
    await Promise.all(pendingWrites);
  }

  function restore() {
    globalThis.fetch = originalFetch;
    delete globalThis.caches;
  }

  return { request, upstreamCalls, cacheEntries, flushCache, restore, env };
}

test('signed stream follows one Archive redirect, forwards Range and streams exact 206 bytes', async () => {
  const state = setup();
  try {
    const requestUrl = new URL(signedUrl());
    const opaqueToken = Buffer.from(requestUrl.searchParams.get('t'), 'base64url').toString('utf8');
    assert.equal(opaqueToken.includes('archive.org'), false, 'token ciphertext must not reveal the upstream URL');
    const response = await state.request('stream', { range: 'bytes=20-39' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('Content-Range'), 'bytes 20-39/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '20');
    assert.equal(response.headers.get('Content-Disposition'), 'inline');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(20, 20));
    assert.deepEqual(state.upstreamCalls.map(call => call.url.split('/')[2]), [
      'archive.org',
      'ia903.us.archive.org',
    ]);
    assert.equal(state.upstreamCalls[1].range, 'bytes=20-39');
  } finally {
    state.restore();
  }
});

test('mobile video element signed ranged stream preserves MP4 and CORS headers end-to-end', async () => {
  const state = setup();
  try {
    const response = await state.request('stream', { range: 'bytes=0-1023' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.equal(response.headers.get('Content-Length'), '1024');
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-1023/' + TOTAL);
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), APP_ORIGIN);
    assert.match(response.headers.get('Access-Control-Expose-Headers') || '', /Content-Length/);
    assert.match(response.headers.get('Access-Control-Expose-Headers') || '', /Content-Range/);
    assert.match(response.headers.get('Access-Control-Expose-Headers') || '', /Accept-Ranges/);
    assert.equal(state.upstreamCalls.at(-1).range, 'bytes=0-1023');
    assert.equal(state.upstreamCalls.at(-1).acceptEncoding, 'identity');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(0, TOTAL));
  } finally {
    state.restore();
  }
});

test('preserves Range on Archive.org 302 redirects even if fetch mutates the first-hop Headers object', async () => {
  const state = setup({ mutateRedirectHeaders: true });
  try {
    const response = await state.request('stream', { range: 'bytes=30-49' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 30-49/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(30, 20));
    assert.equal(state.upstreamCalls[0].range, 'bytes=30-49');
    assert.equal(state.upstreamCalls[1].range, 'bytes=30-49');
  } finally {
    state.restore();
  }
});

test('signed download forces attachment and remains Range/resume compatible', async () => {
  const state = setup();
  try {
    const response = await state.request('download', { range: 'bytes=100-149' });
    assert.equal(response.status, 206);
    assert.match(response.headers.get('Content-Disposition'), /^attachment;/);
    assert.match(response.headers.get('Content-Disposition'), /Test Feature\.mp4/);
    assert.equal(response.headers.get('Content-Range'), 'bytes 100-149/' + TOTAL);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(100, 50));
  } finally {
    state.restore();
  }
});

test('signed download recovers the total size from HEAD when GET is streamed without Content-Length', async () => {
  const state = setup({ omitGetContentLength: true });
  try {
    const response = await state.request('download');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    assert.match(response.headers.get('Content-Length'), /^\d+$/);
    assert.equal(response.headers.get('Content-Encoding'), null);
    assert.equal(response.headers.get('Transfer-Encoding'), null);
    assert.match(response.headers.get('Content-Disposition'), /^attachment;/);
    assert.ok(state.upstreamCalls.every(call => call.acceptEncoding === 'identity'));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(0, TOTAL));
    assert.deepEqual(state.upstreamCalls.map(call => call.method), ['HEAD', 'HEAD', 'GET', 'GET']);
  } finally {
    state.restore();
  }
});

test('signed download discovers total size with a one-byte range when Archive HEAD omits it', async () => {
  const state = setup({ omitGetContentLength: true, omitHeadContentLength: true });
  try {
    const response = await state.request('download');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Length'), String(TOTAL));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(0, TOTAL));
    assert.ok(state.upstreamCalls.some(call => call.method === 'GET' && call.range === 'bytes=0-0'));
  } finally {
    state.restore();
  }
});

test('HEAD returns metadata without a response body and OPTIONS avoids upstream calls', async () => {
  const state = setup();
  try {
    const head = await state.request('stream', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Length'), String(TOTAL));
    assert.equal(head.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(await head.text(), '');

    const before = state.upstreamCalls.length;
    const options = await state.request('stream', { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('Access-Control-Allow-Origin'), APP_ORIGIN);
    assert.match(options.headers.get('Access-Control-Allow-Methods'), /GET/);
    assert.match(options.headers.get('Access-Control-Allow-Headers'), /Range/);
    assert.match(options.headers.get('Access-Control-Expose-Headers'), /Content-Range/);
    assert.equal(state.upstreamCalls.length, before);
  } finally {
    state.restore();
  }
});

test('rejects forged signatures and third-party Origins before Archive fetch', async () => {
  const state = setup();
  try {
    const invalid = await state.request('stream', { signatureOverride: 'A'.repeat(43) });
    assert.equal(invalid.status, 403);
    const hotlink = await state.request('stream', { origin: 'https://evil.example' });
    assert.equal(hotlink.status, 403);
    assert.equal(state.upstreamCalls.length, 0);
  } finally {
    state.restore();
  }
});

test('rejects malformed and multi-range probes without Archive subrequests', async () => {
  const state = setup();
  try {
    for (const range of ['bytes=0-0,2-3', 'bytes=-0', 'bytes=10-2', 'bytes=abc-def']) {
      const response = await state.request('stream', { range });
      assert.equal(response.status, 400, range);
    }
    assert.equal(state.upstreamCalls.length, 0);
  } finally {
    state.restore();
  }
});

test('caches small exact immutable ranges and serves a repeat range without another origin fetch', async () => {
  const state = setup();
  try {
    const first = await state.request('stream', { range: 'bytes=200-219' });
    assert.equal(first.status, 206);
    assert.equal(first.headers.get('X-Range-Cache'), 'MISS');
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), bytes(200, 20));
    await state.flushCache();
    const calls = state.upstreamCalls.length;

    const second = await state.request('stream', { range: 'bytes=200-219' });
    assert.equal(second.status, 206);
    assert.equal(second.headers.get('X-Range-Cache'), 'HIT');
    assert.equal(second.headers.get('Content-Range'), 'bytes 200-219/' + TOTAL);
    assert.deepEqual(new Uint8Array(await second.arrayBuffer()), bytes(200, 20));
    assert.equal(state.upstreamCalls.length, calls);
  } finally {
    state.restore();
  }
});

test('does not cache open-ended or large ranges', async () => {
  const state = setup();
  try {
    const response = await state.request('stream', { range: 'bytes=0-' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-1023/1024');
    assert.equal(response.headers.get('X-Range-Cache'), null);
    await response.arrayBuffer();
    assert.equal(state.cacheEntries.size, 0);
  } finally {
    state.restore();
  }
});


test('rejects an Archive origin that ignores Range instead of falsely returning 200', async () => {
  const state = setup({ ignoreRange: true });
  try {
    const response = await state.request('stream', { range: 'bytes=0-99' });
    assert.equal(response.status, 502);
    assert.match(await response.text(), /did not honour/);
  } finally {
    state.restore();
  }
});

test('rejects a mismatched Content-Range before returning the MP4 bytes', async () => {
  const state = setup({ badContentRange: true });
  try {
    const response = await state.request('stream', { range: 'bytes=20-39' });
    assert.equal(response.status, 502);
    assert.equal(state.upstreamCalls.length, 2);
  } finally {
    state.restore();
  }
});

test('validates suffix byte ranges against the final Archive file length', async () => {
  const state = setup();
  try {
    const response = await state.request('stream', { range: 'bytes=-20' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes ' + (TOTAL - 20) + '-' + (TOTAL - 1) + '/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '20');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(TOTAL - 20, 20));
  } finally {
    state.restore();
  }
});

test('passes Archive 429 and 503 with Retry-After and without replacing the status', async () => {
  for (const status of [429, 503]) {
    const state = setup({ originStatus: status });
    try {
      const response = await state.request('stream');
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Retry-After'), '15');
      assert.equal(await response.text(), 'Archive temporarily unavailable');
    } finally {
      state.restore();
    }
  }
});

test('app lock rejects signed stream before any Archive fetch', async () => {
  const state = setup({ lock: true });
  try {
    const response = await state.request('stream');
    assert.equal(response.status, 423);
    assert.equal(state.upstreamCalls.length, 0);
  } finally {
    state.restore();
  }
});

test('redirect download hybrid mode consumes Worker request but leaves file bytes on Archive', async () => {
  const state = setup();
  try {
    state.env.DOWNLOAD_MODE = 'redirect';
    const response = await state.request('download');
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.get('Location')).hostname, 'archive.org');
    assert.equal(new URL(response.headers.get('Location')).pathname.startsWith('/download/test-film/'), true);
    assert.equal(new URL(response.headers.get('Location')).searchParams.get('download'), '1');
    assert.equal(state.upstreamCalls.length, 0);
  } finally {
    state.restore();
  }
});

test('expired signatures, wrong mode tokens, and non-MP4 signed URLs are rejected', async () => {
  const state = setup();
  try {
    const expired = new URL(signedUrl());
    const expiredPayload = {
      v: 1, id: '59', url: ARCHIVE_URL, name: 'Test Feature', mode: 'stream',
      exp: Math.floor(Date.now() / 1000) - 1,
    };
    const iv = Buffer.alloc(12, 9);
    const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(SECRET).digest(), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(expiredPayload), 'utf8'), cipher.final()]);
    const token = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
    expired.searchParams.set('t', token);
    expired.searchParams.set('s', createHmac('sha256', SECRET).update(token).digest('base64url'));
    const response = await state.request('stream', { url: expired.toString() });
    assert.equal(response.status, 403);

    const wrongModeUrl = new URL(signedUrl('download'));
    wrongModeUrl.pathname = '/stream';
    const wrongMode = await state.request('stream', { url: wrongModeUrl.toString() });
    assert.equal(wrongMode.status, 403);

    const nonMp4 = await state.request('stream', { url: signedUrl('stream', 'https://archive.org/download/test-film/video.mkv') });
    assert.equal(nonMp4.status, 403);
    assert.equal(state.upstreamCalls.length, 0);
  } finally {
    state.restore();
  }
});


test('forwards a non-zero native video seek range and returns an accurate 206 response', async () => {
  const state = setup();
  try {
    const response = await state.request('stream', { range: 'bytes=1000-2000' });
    assert.equal(response.status, 206);
    assert.equal(state.upstreamCalls.at(-1).range, 'bytes=1000-2000');
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('Content-Range'), 'bytes 1000-1023/' + TOTAL);
    assert.equal(response.headers.get('Content-Length'), '24');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes(1000, 24));
  } finally {
    state.restore();
  }
});
