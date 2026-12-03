import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import './index.css';

document.title = 'Reelsbox — Films worth finding';
const canonical = 'https://reelboxe.vercel.app' + location.pathname;
let canonicalTag = document.querySelector('link[rel="canonical"]');
if (!canonicalTag) { canonicalTag = document.createElement('link'); canonicalTag.rel = 'canonical'; document.head.appendChild(canonicalTag); }
canonicalTag.href = canonical;

window.__REELBOX_APP_MOUNTED__ = true;
if (location.pathname !== '/' && location.pathname !== '') document.documentElement.classList.add('reelbox-app-ready');
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode><ErrorBoundary><App /></ErrorBoundary></React.StrictMode>
);
