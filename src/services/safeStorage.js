/**
 * Mobile browsers and installed webviews can expose localStorage but deny access
 * to it (for example, in restricted/private storage contexts). Storage must never
 * be able to take down the application shell.
 */
export function readLocalStorage(key) {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeLocalStorage(key, value) {
  try {
    if (typeof window === 'undefined') return false;
    window.localStorage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

export function removeLocalStorage(key) {
  try {
    if (typeof window === 'undefined') return false;
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
