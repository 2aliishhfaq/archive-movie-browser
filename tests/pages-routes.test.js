import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const redirects = readFileSync(new URL('../public/_redirects', import.meta.url), 'utf8');
const unavailable = JSON.parse(readFileSync(new URL('../public/api-unavailable.json', import.meta.url), 'utf8'));
test('Cloudflare Pages backup rewrites admin slash forms to the SPA entry', () => {
  for (const route of ['/admin /index.html 200', '/admin/ /index.html 200', '/admin/* /index.html 200']) {
    assert.ok(redirects.includes(route + '\n'), 'missing ' + route);
  }
});
test('Cloudflare Pages backup does not fake API success with index.html', () => {
  assert.ok(redirects.includes('/api/* /api-unavailable.json 404\n'));
  assert.match(unavailable.error, /does not host API functions/i);
});