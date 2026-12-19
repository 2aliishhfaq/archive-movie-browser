import test from 'node:test';
import assert from 'node:assert/strict';
import { sitemap } from '../../api/sitemap.js';

test('sitemap lists only the public ReelBox homepage on the live Vercel host', () => {
  const xml = sitemap();
  assert.match(xml, /<loc>https:\/\/reelboxe\.vercel\.app\/<\/loc>/);
  assert.doesNotMatch(xml, /orphanedfilms\.com|\/admin|\/browse|\/tv|\/lists|\/channels/);
});
