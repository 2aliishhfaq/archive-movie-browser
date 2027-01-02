import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('Native Banner uses one canonical exact Adsterra zone and isolated container', async () => {
  const component = await read('src/components/AdBanner.jsx');
  const frame = await read('public/adsterra-native-frame.js');
  const app = await read('src/App.jsx');
  assert.match(component, /container-58e04f4bf1f5bb00db9df46d9d7008b3/);
  assert.match(frame, /bancadeltempoidea\.org\/21\/58e04f4bf1f5bb00db9df46d9d7008b3/);
  assert.match(frame, /script\.fetchPriority = 'high'/);
  assert.match(frame, /setAttribute\('data-cfasync', 'false'\)/);
  assert.match(frame, /querySelectorAll\('#' \+ containerId\)/);
  assert.match(frame, /duplicate-container-id/);
  assert.match(frame, /reelbox-adsterra-resize/);
  assert.match(component, /event\.data\?\.type === 'reelbox-adsterra-resize'/);
  assert.match(component, /referrerPolicy="strict-origin-when-cross-origin"/);
  assert.equal((app.match(/<AdBanner\b/g) || []).length, 1, 'exactly one React Native Banner mount');
  assert.match(component, /createPortal/);
  assert.match(component, /document\.body\.appendChild\(host\)/);
  assert.match(component, /host\.dataset\.reelboxNativeBannerHost = 'true'/);
  assert.match(component, /window\.addEventListener\('scroll', updatePosition, true\)/);
  assert.match(component, /host\.style\.setProperty\('visibility'/);
  assert.doesNotMatch(component, /target\.appendChild\(host\)/);
  assert.doesNotMatch(component, /target\.removeChild\(host\)/);
  assert.match(app, /id="adsterra-banner-browse-anchor"/);
  assert.match(app, /id="adsterra-banner-modal-anchor"/);
  assert.match(app, /<AdBanner inModal=\{Boolean\(selected\)\} \/>/);
  assert.doesNotMatch(component + frame, /document\.write\s*\(|\beval\s*\(/);
});

test('Native Banner reserves responsive mobile, laptop and TV-safe geometry', async () => {
  const css = await read('src/index.css');
  assert.match(css, /@media \(max-width: 767px\)[\s\S]*?min-height: 90px/);
  assert.match(css, /@media \(min-width: 768px\) and \(max-width: 1919px\)[\s\S]*?min-height: 110px/);
  assert.match(css, /@media \(min-width: 1920px\)[\s\S]*?min-height: 130px/);
  assert.match(css, /padding: 12px clamp\(16px, 4vw, 64px\)/);
  assert.match(css, /max-width: 100% !important/);
  assert.match(css, /\.ad-banner-anchor \{[\s\S]*?min-height: 125px/);
  assert.match(css, /\.ad-banner-anchor \{[\s\S]*?order: 6/);
  assert.match(css, /data-reelbox-native-banner-host/);
});

test('Popunder uses the exact singleton and strict 10-minute eligible-click cooldown', async () => {
  const app = await read('src/App.jsx');
  assert.match(app, /aarems\.org\/1\/88e66ab7b14641fe6a744cb797541fb9/);
  assert.match(app, /reelbox_popunder_last_ts/);
  assert.match(app, /const cooldownMs = 600000/);
  assert.match(app, /setAttribute\('data-cfasync', 'false'\)/);
  assert.match(app, /document\.head\.appendChild\(script\)/);
  assert.match(app, /\.view-all-button, \.category-back-button, \.pagination button/);
  assert.match(app, /\.player-modal, \.modal-backdrop, video, \.shelf-movie-card, \.movie-card, \.download-button/);
});

test('Social Bar uses the exact singleton and both provider origins are allowed by CSP', async () => {
  const app = await read('src/App.jsx');
  const config = await read('vercel.json');
  const headers = await read('public/_headers');
  assert.match(app, /bancadeltempoidea\.org\/14\/10fad009d58c7ec558e405db6bf3466a/);
  assert.match(app, /data-reelbox-adsterra="social-bar"/);
  assert.match(app, /setAttribute\('data-cfasync', 'false'\)/);
  for (const origin of ['https://aarems.org', 'https://bancadeltempoidea.org']) {
    assert.ok(config.includes(origin), origin + ' missing from Vercel CSP');
    assert.ok(headers.includes(origin), origin + ' missing from static CSP');
  }
});
