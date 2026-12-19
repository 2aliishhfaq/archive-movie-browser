import React from 'react';
import ReactDOM from 'react-dom/client';
import AdminPanel from './AdminPanel.jsx';
import ErrorBoundary from './components/ErrorBoundary';
import { isAdminPath } from './services/appRoutes.js';
import { recoverStaleAppAssets, repairAppShell, isStaleAppAssetError } from './services/appRecovery.js';
import './index.css';

document.title = 'ReelBox — Films worth finding';
const canonical = 'https://reelboxe.vercel.app' + location.pathname;
let canonicalTag = document.querySelector('link[rel="canonical"]');
if (!canonicalTag) { canonicalTag = document.createElement('link'); canonicalTag.rel = 'canonical'; document.head.appendChild(canonicalTag); }
canonicalTag.href = canonical;

window.__REELBOX_APP_MOUNTED__ = true;
document.documentElement.classList.add('reelbox-app-ready');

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

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('ReelBox root element is missing');
const root = ReactDOM.createRoot(rootElement);

// Keep the administrator entry independent from the public catalogue application.
// A catalogue-side startup/effect failure must not prevent /admin from mounting.
const app = isAdminPath(window.location.pathname)
  ? <AdminPanel />
  : <React.Suspense fallback={<main className="app-crash-screen" role="status"><div className="app-crash-card"><p className="app-crash-eyebrow">REELBOX</p><h1>Loading ReelBox…</h1></div></main>}>
      {React.createElement(React.lazy(() => import('./App.jsx')))}
    </React.Suspense>;

root.render(
  <React.StrictMode>
    <ErrorBoundary autoRecover onRecover={repairAppShell}>{app}</ErrorBoundary>
  </React.StrictMode>
);
