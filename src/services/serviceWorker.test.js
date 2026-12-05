import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../public/sw.js', import.meta.url), 'utf8');

function createWorkerContext({ fetchImpl = globalThis.fetch, cacheKeys = [] } = {}) {
  const listeners = new Map();
  const deleted = [];
  const stored = [];
  const cache = { addAll: async paths => stored.push(...paths) };
  const caches = {
    open: async () => cache,
    keys: async () => cacheKeys,
    delete: async key => { deleted.push(key); return true; },
  };
  const self = {
    location: { origin: 'https://reelbox.test' },
    clients: { claim: async () => true },
    skipWaiting: async () => true,
    addEventListener: (type, callback) => listeners.set(type, callback),
  };
  vm.runInNewContext(source, { self, caches, fetch: fetchImpl, Response, URL, Promise });
  return { listeners, deleted, stored };
}

test('new SW shell does not cache the home document or revive stale index.html', async () => {
  let request;
  const worker = createWorkerContext({
    fetchImpl: async value => { request = value; throw new Error('offline'); },
  });
  let responsePromise;
  worker.listeners.get('fetch')({
    request: { method: 'GET', url: 'https://reelbox.test/', mode: 'navigate' },
    respondWith: promise => { responsePromise = promise; },
  });
  const response = await responsePromise;
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /ReelBox is offline/);
  assert.equal(body.includes('/assets/'), false);
  assert.equal(request.url, 'https://reelbox.test/');
});

test('navigation uses the network when available', async () => {
  let fetched = false;
  let fetchedUrl = '';
  const worker = createWorkerContext({
    fetchImpl: async _request => {
      fetched = true;
      fetchedUrl = _request.url;
      return new Response('fresh app html', { status: 200 });
    },
  });
  let responsePromise;
  worker.listeners.get('fetch')({
    request: { method: 'GET', url: 'https://reelbox.test/', mode: 'navigate' },
    respondWith: promise => { responsePromise = promise; },
  });
  const response = await responsePromise;
  assert.equal(fetched, true);
  assert.equal(fetchedUrl, 'https://reelbox.test/');
  assert.equal(await response.text(), 'fresh app html');
});

test('activation deletes old ReelBox shell caches but preserves unrelated caches', async () => {
  const worker = createWorkerContext({ cacheKeys: ['reelbox-shell-v1', 'reelbox-shell-v2', 'other-app-cache'] });
  let activation;
  worker.listeners.get('activate')({ waitUntil: promise => { activation = promise; } });
  await activation;
  assert.deepEqual(worker.deleted, ['reelbox-shell-v1']);
});

test('install shell pre-caches only static app metadata and icons', async () => {
  const worker = createWorkerContext();
  let installation;
  worker.listeners.get('install')({ waitUntil: promise => { installation = promise; } });
  await installation;
  assert.deepEqual(worker.stored, ['/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png']);
});
