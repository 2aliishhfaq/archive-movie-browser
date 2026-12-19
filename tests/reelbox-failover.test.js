import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../public/reelbox-failover.js', import.meta.url), 'utf8');

function run({ hostname = 'reelboxe.vercel.app', mounted = false } = {}) {
  let scheduled;
  let destination;
  const window = {
    location: {
      hostname,
      pathname: '/admin',
      search: '?from=watch',
      hash: '#section',
      replace(value) { destination = value; },
    },
    __REELBOX_APP_MOUNTED__: mounted,
    setTimeout(callback, delay) {
      scheduled = { callback, delay };
      return 17;
    },
  };
  vm.runInNewContext(source, { window, URL });
  return { window, scheduled, get destination() { return destination; } };
}

test('schedules a backup redirect on primary host after boot timeout', () => {
  const result = run();
  assert.equal(result.scheduled.delay, 10000);
  result.scheduled.callback();
  assert.equal(result.destination, 'https://reelbox-static-backup.pages.dev/admin?from=watch#section');
});

test('does not redirect when the application has mounted', () => {
  const result = run({ mounted: true });
  assert.equal(result.scheduled, undefined);
});

test('does not redirect from the Cloudflare Pages backup host', () => {
  const result = run({ hostname: 'reelbox-static-backup.pages.dev' });
  assert.equal(result.scheduled, undefined);
});

test('does not redirect if app mounts before the timeout fires', () => {
  const result = run();
  result.window.__REELBOX_APP_MOUNTED__ = true;
  result.scheduled.callback();
  assert.equal(result.destination, undefined);
});
