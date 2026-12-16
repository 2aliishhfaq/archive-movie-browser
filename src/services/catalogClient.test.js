import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fetchCatalogRevision } from './catalogClient.js';

test('reads the global catalogue revision from the Worker without caching the version response', async t => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://archive-movie-proxy.2aliishhfaq.workers.dev/catalog/version');
    assert.equal(options.cache, 'no-store');
    assert.equal(new Headers(options.headers).get('Accept'), 'application/json');
    return Response.json({ version: '12345', cacheable: true });
  };
  assert.equal(await fetchCatalogRevision(), '12345');
});

test('does not signal a catalogue change when the revision is unavailable or invalid', async t => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  globalThis.fetch = async () => Response.json({ version: null, cacheable: false });
  assert.equal(await fetchCatalogRevision(), null);
  globalThis.fetch = async () => Response.json({ version: 'not-a-version', cacheable: true });
  assert.equal(await fetchCatalogRevision(), null);
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  assert.equal(await fetchCatalogRevision(), null);
});

test('active catalogue pages poll only the revision and reload the full catalogue only when it changes', async () => {
  const app = await readFile(new URL('../App.jsx', import.meta.url), 'utf8');
  assert.match(app, /setInterval\(checkRevision, 5000\)/);
  assert.match(app, /fetchCatalogRevision\(controller\.signal\)/);
  assert.match(app, /else if \(revision !== currentRevision\)/);
  assert.match(app, /setCatalogRefresh\(value => value \+ 1\)/);
  assert.match(app, /document\.visibilityState === 'hidden'/);
  assert.match(app, /document\.addEventListener\('visibilitychange', onVisibility\)/);
});
