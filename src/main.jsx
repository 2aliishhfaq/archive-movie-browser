import 'abortcontroller-polyfill/dist/abortcontroller-polyfill-only';
import 'whatwg-fetch';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import { recoverStaleAppAssets, repairAppShell, isStaleAppAssetError } from './services/appRecovery.js';
import './index.css';
import './legacy.css';

document.title = 'ReelBox — Films worth finding';
const canonical = 'https://reelboxe.vercel.app' + location.pathname;
let canonicalTag = document.querySelector('link[rel="canonical"]');
if (!canonicalTag) { canonicalTag = document.createElement('link'); canonicalTag.rel = 'canonical'; document.head.appendChild(canonicalTag); }
canonicalTag.href = canonical;

window.__REELBOX_APP_MOUNTED__ = true;
if (location.pathname !== '/' && location.pathname !== '') document.documentElement.classList.add('reelbox-app-ready');

// A PWA can reopen an old HTML shell after an interrupted update. Vite exposes
// preload failures before the lazy screen is rendered; repair once, not forever.
window.addEventListener('vite:preloadError', event => {
  if (!isStaleAppAssetError(event?.payload) && !isStaleAppAssetError(event?.message)) return;
  event.preventDefault?.();
  recoverStaleAppAssets().catch(() => {});
});

window.addEventListener('error', event => {
  if (isStaleAppAssetError(event?.error) || isStaleAppAssetError(event?.message)) {
    recoverStaleAppAssets().catch(() => {});
  }
});
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode><ErrorBoundary autoRecover onRecover={repairAppShell}><App /></ErrorBoundary></React.StrictMode>
);
