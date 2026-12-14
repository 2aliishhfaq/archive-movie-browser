import test from 'node:test';
import assert from 'node:assert/strict';
import { getArchiveCatalogFallbackBlockReason } from './catalogFallback.js';

test('blocks broad Archive.org fallback for curated category pages', () => {
  assert.equal(
    getArchiveCatalogFallbackBlockReason(new URLSearchParams('category=Action+Movie')),
    'The "Action Movie" collection is temporarily unavailable. Please try again shortly.'
  );
  assert.equal(getArchiveCatalogFallbackBlockReason(new URLSearchParams('category=%20%20')), null);
});

test('keeps general Archive.org fallback available for home and search views', () => {
  assert.equal(getArchiveCatalogFallbackBlockReason(new URLSearchParams('limit=24')), null);
  assert.equal(getArchiveCatalogFallbackBlockReason(new URLSearchParams('q=matrix')), null);
});
