import test from 'node:test';
import assert from 'node:assert/strict';
import { isDesktopInstallSurface, isStandaloneInstallMode } from './pwaInstall.js';

test('desktop Chromium-style browser is eligible for the install prompt', () => {
  const windowRef = {
    innerWidth: 1440,
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' },
  };
  assert.equal(isDesktopInstallSurface(windowRef), true);
});

test('mobile and narrow browser windows do not get the desktop install prompt', () => {
  assert.equal(isDesktopInstallSurface({ innerWidth: 390, navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile' } }), false);
  assert.equal(isDesktopInstallSurface({ innerWidth: 600, navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130 Safari/537.36' } }), false);
});

test('standalone and fullscreen app windows are detected as already installed', () => {
  assert.equal(isStandaloneInstallMode({ matchMedia: query => ({ matches: query.includes('standalone') }), navigator: {} }), true);
  assert.equal(isStandaloneInstallMode({ matchMedia: () => ({ matches: false }), navigator: { standalone: true } }), true);
  assert.equal(isStandaloneInstallMode({ matchMedia: () => ({ matches: false }), navigator: {} }), false);
});
