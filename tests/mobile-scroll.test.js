import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [appCss, bootHtml] = await Promise.all([
  readFile(new URL('../src/index.css', import.meta.url), 'utf8'),
  readFile(new URL('../index.html', import.meta.url), 'utf8'),
]);

test('loaded movie shelves allow both vertical page scroll and horizontal shelf swipe', () => {
  const shelfRule = appCss.match(/\.shelf-track\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(shelfRule, /touch-action\s*:\s*pan-x\s+pan-y/);
  assert.match(shelfRule, /-webkit-overflow-scrolling\s*:\s*touch/);
  assert.doesNotMatch(shelfRule, /touch-action\s*:\s*pan-x\s*[;}]/);
});

test('initial loading shelves allow both vertical page scroll and horizontal shelf swipe', () => {
  const bootRule = bootHtml.match(/\.reelbox-boot-track\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(bootRule, /touch-action\s*:\s*pan-x\s+pan-y/);
  assert.match(bootRule, /-webkit-overflow-scrolling\s*:\s*touch/);
  assert.doesNotMatch(bootRule, /touch-action\s*:\s*pan-x\s*[;}]/);
});
