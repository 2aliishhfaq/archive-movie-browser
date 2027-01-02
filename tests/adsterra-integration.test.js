import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('Adsterra native banner uses the exact container in an isolated, referrer-preserving frame', async () => {
  const component = await read('src/components/AdBanner.jsx');
  const frame = await read('public/adsterra-native-frame.js');
  assert.match(component, /VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL/);
  assert.match(component, /VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID/);
  assert.match(component, /VITE_ADSTERRA_NATIVE_BANNER_SHELF_ZONES_JSON/);
  assert.match(component, /VITE_ADSTERRA_NATIVE_BANNER_MODAL_SCRIPT_URL/);
  assert.ok(component.includes('shelfZones.find(item => item.placement === placement)'));
  assert.ok(component.includes('containers.has(zone.containerId)'));
  assert.ok(component.includes('getZoneConfig(placement)'));
  assert.match(component, /srcDoc=\{srcDoc\}/);
  assert.match(component, /referrerPolicy="strict-origin-when-cross-origin"/);
  assert.match(component, /containerId\.replace\(\/\^container-/);
  assert.match(frame, /data-cfasync/);
  assert.match(frame, /insertBefore\(script, slot\)/);
  assert.doesNotMatch(component + frame, /document\.write\s*\(|\beval\s*\(/);
});

test('Adsterra slots are placed after every second browse shelf and at modal/footer positions', async () => {
  const app = await read('src/App.jsx');
  assert.match(app, /ad-banner-shelf" placement=\{'shelf-'/);
  assert.match(app, /ad-banner-modal" placement="modal"/);
  assert.match(app, /ad-banner-footer" placement="footer"/);
});

test('Popunder is a single head script gated to eligible browse clicks with 10-minute localStorage cooldown', async () => {
  const app = await read('src/App.jsx');
  assert.match(app, /reelbox_popunder_last_ts/);
  assert.match(app, /const cooldownMs = 600000/);
  assert.match(app, /document\.head\.appendChild\(script\)/);
  assert.match(app, /script\.dataset\.reelboxAdsterra = 'popunder'/);
  assert.match(app, /window\.addEventListener\('click', markPopunderGesture, true\)/);
  assert.match(app, /\.view-all-button, \.category-back-button, \.pagination button/);
  assert.match(app, /\.player-modal, \.modal-backdrop, video, \.shelf-movie-card, \.movie-card, \.download-button/);
  assert.doesNotMatch(app, /script\.onload = \(\) => \{ script\.remove\(\); \}/);
});

test('Social Bar stays a singleton and CSP allows configured Adsterra tag origins', async () => {
  const app = await read('src/App.jsx');
  const config = await read('vercel.json');
  const headers = await read('public/_headers');
  assert.match(app, /data-reelbox-adsterra="social-bar"/);
  assert.match(app, /script\.dataset\.reelboxAdsterra = 'social-bar'/);
  for (const origin of ['https://aarems.org', 'https://bancadeltempoidea.org']) {
    assert.ok(config.includes(origin), origin + ' missing from Vercel CSP');
    assert.ok(headers.includes(origin), origin + ' missing from static CSP');
  }
  assert.match(config, /"key": "Referrer-Policy",\s+"value": "strict-origin-when-cross-origin"/);
});
