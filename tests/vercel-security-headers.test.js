import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const globalHeaders = config.headers?.find((entry) => entry.source === '/(.*)')?.headers ?? [];
const headerMap = new Map(globalHeaders.map(({ key, value }) => [key.toLowerCase(), value]));

test('Vercel applies security headers to every route', () => {
  for (const name of [
    'content-security-policy', 'strict-transport-security', 'x-content-type-options',
    'x-frame-options', 'referrer-policy', 'permissions-policy',
  ]) assert.ok(headerMap.has(name), `missing ${name}`);
});

test('CSP blocks unsafe script execution and framing while allowing required ReelBox origins', () => {
  const csp = headerMap.get('content-security-policy');
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(!csp.includes("'unsafe-eval'"));
  assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
  assert.ok(csp.includes('sha256-Sc8DQmSXMBoNnBvAz3/Hgej+zcx7AuILlKHWBQckxx8='));
  assert.ok(csp.includes('https://cdn.jsdelivr.net'));
  assert.ok(csp.includes('https://archive-movie-proxy.2aliishhfaq.workers.dev'));
  assert.ok(csp.includes('https://archive.org'));
});

test('HSTS and anti-clickjacking headers use strict values', () => {
  assert.match(headerMap.get('strict-transport-security'), /^max-age=63072000; includeSubDomains; preload$/);
  assert.equal(headerMap.get('x-frame-options'), 'DENY');
  assert.equal(headerMap.get('x-content-type-options'), 'nosniff');
});
