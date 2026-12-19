import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const redirects = readFileSync(new URL('../public/_redirects', import.meta.url), 'utf8');
const unavailable = JSON.parse(readFileSync(new URL('../public/api-unavailable.json', import.meta.url), 'utf8'));
const notFound = readFileSync(new URL('../public/404.html', import.meta.url), 'utf8');
const lines = redirects.split(String.fromCharCode(10));
test('Cloudflare Pages backup rewrites admin slash forms to the SPA root without canonical redirect loops', () => {
  for (const route of ['/admin / 200', '/admin/ / 200', '/admin/* / 200']) assert.ok(lines.includes(route), 'missing ' + route);
});
test('Cloudflare Pages backup exposes an explicit unavailable page instead of the SPA shell for unknown and API paths', () => {
  assert.match(notFound, /Backend API routes are not hosted on Cloudflare Pages/);
  assert.match(unavailable.error, /does not host API functions/i);
});
