export function isDesktopInstallSurface(windowRef = globalThis.window) {
  if (!windowRef) return false;
  const userAgent = String(windowRef.navigator?.userAgent || '');
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)
    || windowRef.navigator?.userAgentData?.mobile === true;
  return !isMobile && Number(windowRef.innerWidth || 0) >= 768;
}

export function isStandaloneInstallMode(windowRef = globalThis.window) {
  if (!windowRef) return false;
  try {
    return Boolean(
      windowRef.matchMedia?.('(display-mode: standalone)').matches
      || windowRef.matchMedia?.('(display-mode: fullscreen)').matches
      || windowRef.navigator?.standalone === true
    );
  } catch {
    return windowRef.navigator?.standalone === true;
  }
}
