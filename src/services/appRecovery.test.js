import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_CRASH_KEY,
  APP_RECOVERY_KEY,
  isStaleAppAssetError,
  recoverStaleAppAssets,
  repairAppShell,
} from './appRecovery.js';

test('recognizes stale Vite chunks and dynamic import failures', () => {
  assert.equal(isStaleAppAssetError('Failed to fetch dynamically imported module: /assets/App-old.js'), true);
  assert.equal(isStaleAppAssetError(new Error('Loading CSS chunk 12 failed')), true);
  assert.equal(isStaleAppAssetError('Database request failed'), false);
  assert.equal(isStaleAppAssetError('Failed to fetch'), false);
  assert.equal(isStaleAppAssetError(null), false);
});

test('repairs only ReelBox cache and catalogue snapshot without touching admin session', async () => {
  const removed = [];
  const unregistered = [];
  const deleted = [];
  const localStorage = { removeItem: key => removed.push(key) };
  const registrations = [
    { scope: 'https://reelbox.test/', unregister: async () => { unregistered.push('reelbox'); return true; } },
    { scope: 'https://reelbox.test/other/', unregister: async () => { unregistered.push('other'); return true; } },
  ];
  const cacheStore = {
    keys: async () => ['reelbox-shell-v1', 'reelbox-shell-v2', 'other-app-cache'],
    delete: async key => { deleted.push(key); return true; },
  };

  await repairAppShell({
    windowRef: { localStorage, location: { origin: 'https://reelbox.test' } },
    navigatorRef: { serviceWorker: { getRegistrations: async () => registrations } },
    cachesRef: cacheStore,
  });

  assert.deepEqual(removed, ['reelbox-home-shelves-v1']);
  assert.deepEqual(unregistered, ['reelbox']);
  assert.deepEqual(deleted.sort(), ['reelbox-shell-v1', 'reelbox-shell-v2']);
});

test('stale asset recovery reloads once and blocks repeated reload loops', async () => {
  const values = new Map();
  let reloads = 0;
  const sessionStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
  const win = {
    sessionStorage,
    localStorage: { removeItem() {} },
    location: { reload: () => { reloads += 1; } },
  };

  assert.equal(await recoverStaleAppAssets({
    windowRef: win,
    navigatorRef: { serviceWorker: { getRegistrations: async () => [] } },
    cachesRef: { keys: async () => [], delete: async () => true },
  }), true);
  assert.equal(reloads, 1);
  assert.equal(values.get(APP_RECOVERY_KEY), '1');
  assert.equal(await recoverStaleAppAssets({ windowRef: win }), false);
  assert.equal(reloads, 1);
  assert.equal(APP_CRASH_KEY, 'reelbox-root-crash-v1');
});
