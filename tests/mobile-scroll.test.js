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


test('View All catalogue uses a dedicated responsive grid at mobile, tablet and desktop widths', async () => {
  const [catalogApp, catalogCss, compatibilityCss] = await Promise.all([
    readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/index.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/legacy.css', import.meta.url), 'utf8'),
  ]);
  assert.match(catalogApp, /className="grid catalog-grid"/);
  assert.match(catalogCss, /\.catalog-grid\s*\{[^}]*grid-template-columns:\s*repeat\(6,/s);
  assert.match(catalogCss, /@media\s*\(max-width:\s*1050px\)[\s\S]*?\.catalog-grid\s*\{\s*grid-template-columns:\s*repeat\(4,/);
  assert.match(catalogCss, /@media\s*\(max-width:\s*760px\)[\s\S]*?\.catalog-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(3,/);
  assert.match(catalogCss, /@media\s*\(max-width:\s*520px\)[\s\S]*?\.catalog-grid\s*\{\s*grid-template-columns:\s*repeat\(2,/);
  assert.match(catalogCss, /@media\s*\(min-width:\s*1500px\)[\s\S]*?\.catalog-grid\s*\{\s*grid-template-columns:\s*repeat\(7,/);
  const finalGridOverride = compatibilityCss.slice(compatibilityCss.lastIndexOf('.catalog-grid > .movie-card'));
  assert.match(finalGridOverride, /\.catalog-grid > \.movie-card\s*\{[^}]*width:\s*100%/s);
  assert.match(finalGridOverride, /\.catalog-grid > \.movie-card\s*\{[^}]*flex:\s*initial/s);
  assert.ok(compatibilityCss.lastIndexOf('.catalog-grid > .movie-card') > compatibilityCss.lastIndexOf('@media (max-width: 420px)'),
    'the grid sizing guard must come after legacy mobile width overrides');
});

test('View All movie titles wrap into two readable lines instead of truncating every title', async () => {
  const catalogCss = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  const titleRule = catalogCss.match(/\.catalog-grid \.movie-meta strong\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(titleRule, /white-space:\s*normal/);
  assert.match(titleRule, /-webkit-line-clamp:\s*2/);
  assert.match(titleRule, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(titleRule, /white-space:\s*nowrap/);
});
