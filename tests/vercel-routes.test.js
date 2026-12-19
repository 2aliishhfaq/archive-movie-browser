import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const rewrites = config.rewrites || [];
test('Vercel routes all supported IPTV shortcuts to the canonical TV function', () => {
  const expected = new Map([
    ['/api/tv/playlist.m3u', '/api/tv?format=m3u'],
    ['/api/tv/guide.xml', '/api/tv?format=xml'],
    ['/api/tv/channels.m3u', '/api/tv?format=channels'],
    ['/api/tv/films.m3u', '/api/tv?format=films'],
    ['/api/tv/library.zip', '/api/tv?format=library'],
    ['/api/tv/live/:channel', '/api/tv?live=:channel'],
    ['/api/tv/film/:film', '/api/tv?film=:film'],
  ]);
  for (const [source, destination] of expected) {
    assert.ok(rewrites.some(rule => rule.source === source && rule.destination === destination), 'missing rewrite for ' + source);
  }
});
test('Vercel serves the sitemap through its API function', () => {
  assert.ok(rewrites.some(rule => rule.source === '/sitemap.xml' && rule.destination === '/api/sitemap'));
});
test('Vercel serves the admin SPA entry for both slash forms', () => {
  for (const source of ['/admin', '/admin/']) {
    assert.ok(rewrites.some(rule => rule.source === source && rule.destination === '/index.html'), 'missing ' + source);
  }
});