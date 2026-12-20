import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('native video fullscreen fills viewport without side pillarboxing', async () => {
  const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(css, /\.video-frame video:fullscreen[\s\S]*?object-fit:\s*cover\s*!important/);
  assert.match(css, /\.video-frame video:-webkit-full-screen[\s\S]*?object-fit:\s*cover\s*!important/);
  assert.match(css, /\.video-frame:fullscreen video[\s\S]*?object-fit:\s*cover\s*!important/);
  assert.match(css, /object-position:\s*center center\s*!important/);
});
