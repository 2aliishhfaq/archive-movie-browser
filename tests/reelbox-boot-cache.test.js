import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../public/reelbox-boot.js', import.meta.url), 'utf8');

test('fresh homepage catalogue cache is reused without a second Worker fetch', () => {
  assert.match(source, /const CACHE_TIME_KEY = 'reelbox-home-shelves-cached-at-v1'/);
  assert.match(source, /const HOME_CACHE_TTL_MS = 2 \* 60 \* 1000/);
  assert.match(source, /cacheAge >= 0 && cacheAge < HOME_CACHE_TTL_MS/);
  assert.match(source, /window\.__REELBOX_HOME_CATALOG_PROMISE__ = Promise\.resolve\(cached\)/);
  assert.match(source, /localStorage\.setItem\(CACHE_TIME_KEY, String\(Date\.now\(\)\)\)/);
});
