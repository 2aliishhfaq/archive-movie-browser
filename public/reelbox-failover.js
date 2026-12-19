(() => {
  'use strict';

  // Best-effort frontend boot fallback; this cannot handle a Vercel platform/DNS outage.
  const PRIMARY_HOST = 'reelboxe.vercel.app';
  const BACKUP_ORIGIN = 'https://reelbox-static-backup.pages.dev';
  const BOOT_TIMEOUT_MS = 10000;

  if (window.location.hostname !== PRIMARY_HOST || window.__REELBOX_APP_MOUNTED__) return;

  window.__REELBOX_FAILOVER_TIMER__ = window.setTimeout(() => {
    if (window.__REELBOX_APP_MOUNTED__) return;
    const destination = new URL(
      window.location.pathname + window.location.search + window.location.hash,
      BACKUP_ORIGIN,
    );
    window.location.replace(destination.toString());
  }, BOOT_TIMEOUT_MS);
})();
