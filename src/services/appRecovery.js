export const APP_SHELL_CACHE_PREFIX = 'reelbox-shell-';
export const APP_CRASH_KEY = 'reelbox-root-crash-v1';
export const APP_RECOVERY_KEY = 'reelbox-root-recovery-v1';

export function isStaleAppAssetError(value) {
  const message = typeof value === 'string'
    ? value
    : value && typeof value.message === 'string'
      ? value.message
      : '';
  return /loading (?:css )?chunk|dynamically imported module|module script|importing a module script/i.test(message);
}

/**
 * Remove only ReelBox's disposable shell/cache state. Do not touch admin session,
 * saved profile, favourites, or any unrelated origin storage.
 */
export async function repairAppShell(environment = {}) {
  const win = environment.windowRef || (typeof window !== 'undefined' ? window : null);
  const nav = environment.navigatorRef || (typeof navigator !== 'undefined' ? navigator : null);
  const cacheStore = environment.cachesRef || (typeof caches !== 'undefined' ? caches : null);

  try { win?.localStorage?.removeItem('reelbox-home-shelves-v1'); } catch { /* Optional storage. */ }

  const tasks = [];
  if (nav?.serviceWorker?.getRegistrations) {
    tasks.push(nav.serviceWorker.getRegistrations().then(registrations => {
      const appScope = win?.location?.origin ? win.location.origin + '/' : null;
      const appRegistrations = appScope
        ? registrations.filter(registration => registration.scope === appScope)
        : registrations;
      return Promise.allSettled(appRegistrations.map(registration => registration.unregister()));
    }).catch(() => []));
  }
  if (cacheStore?.keys && cacheStore?.delete) {
    tasks.push(cacheStore.keys().then(keys =>
      Promise.allSettled(keys
        .filter(key => key.startsWith(APP_SHELL_CACHE_PREFIX))
        .map(key => cacheStore.delete(key)))
    ).catch(() => []));
  }
  await Promise.allSettled(tasks);
  return true;
}

/** Prevent stale-chunk reload loops: one repair attempt until the app mounts. */
export async function recoverStaleAppAssets(environment = {}) {
  const win = environment.windowRef || (typeof window !== 'undefined' ? window : null);
  if (!win) return false;

  try {
    if (win.sessionStorage.getItem(APP_RECOVERY_KEY) === '1') return false;
    win.sessionStorage.setItem(APP_RECOVERY_KEY, '1');
  } catch { /* Recovery can still proceed when session storage is blocked. */ }

  await repairAppShell({ ...environment, windowRef: win });
  win.location.reload();
  return true;
}
