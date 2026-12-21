/* Cloudflare Web Analytics manual beacon for ReelBox.
 * Only public catalogue traffic is measured. Keep the admin dashboard out.
 * Cloudflare's beacon measures anonymous page views and real-user performance,
 * not named identities or per-film watch durations.
 */
(() => {
  try {
    if (/^\/admin(?:\/|$)/i.test(window.location.pathname)) return;
    if (window.__REELBOX_CF_ANALYTICS_LOADED__) return;
    window.__REELBOX_CF_ANALYTICS_LOADED__ = true;

    const beacon = document.createElement('script');
    beacon.type = 'module';
    beacon.src = 'https://static.cloudflareinsights.com/beacon.min.js';
    beacon.dataset.cfBeacon = JSON.stringify({ token: 'b9cdc7c01e114de0bebb1d594e62f630' });
    document.head.appendChild(beacon);
  } catch {
    // Analytics must never interfere with catalogue rendering or video playback.
  }
})();
