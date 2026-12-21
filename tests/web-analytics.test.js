import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const loader = readFileSync(new URL('../public/reelbox-analytics.js', import.meta.url), 'utf8');
const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const headers = config.headers?.find(entry => entry.source === '/(.*)')?.headers ?? [];
const csp = headers.find(entry => entry.key.toLowerCase() === 'content-security-policy')?.value ?? '';

test('Cloudflare Web Analytics beacon is installed on the app shell', () => {
  assert.match(html, /src="\\/reelbox-analytics\\.js"/);
  assert.match(loader, /static\\.cloudflareinsights\\.com\\/beacon\\.min\\.js/);
  assert.match(loader, /b9cdc7c01e114de0bebb1d594e62f630/);
});

test('Cloudflare Web Analytics excludes the private admin route and prevents duplicates', () => {
  assert.ok(loader.includes('/admin(?:/'), 'admin route is excluded');
  assert.ok(loader.includes('window.__REELBOX_CF_ANALYTICS_LOADED__'));
});

test('CSP permits the Cloudflare beacon and its manual analytics endpoint without weakening script policy', () => {
  const scriptSrc = csp.split(';').find(value => value.trim().startsWith('script-src')) ?? '';
  const connectSrc = csp.split(';').find(value => value.trim().startsWith('connect-src')) ?? '';
  assert.ok(scriptSrc.includes('https://static.cloudflareinsights.com'));
  assert.ok(connectSrc.includes('https://cloudflareinsights.com'));
  assert.ok(!scriptSrc.includes("'unsafe-inline'"));
  assert.ok(!scriptSrc.includes("'unsafe-eval'"));
});
