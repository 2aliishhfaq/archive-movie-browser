// Keep recovery bounded: a bad manifest or unsupported stream must reach the
// existing Archive fallback instead of looping forever.
export const HLS_RECOVERY_LIMITS = Object.freeze({
  networkRetries: 2,
  mediaRecoveries: 1,
  retryDelaysMs: Object.freeze([1000, 3000]),
  offlineWaitMs: 30000,
  scriptLoadTimeoutMs: 12000,
  startupTimeoutMs: 45000,
});

export function getHlsRecoveryAction({
  fatal,
  type,
  networkErrorType,
  mediaErrorType,
  responseCode,
  online = true,
  networkRetries = 0,
  mediaRecoveries = 0,
}) {
  if (!fatal) return 'ignore';

  if (type === mediaErrorType) {
    return mediaRecoveries < HLS_RECOVERY_LIMITS.mediaRecoveries ? 'recover-media' : 'fallback';
  }

  if (type === networkErrorType) {
    if (networkRetries >= HLS_RECOVERY_LIMITS.networkRetries) return 'fallback';
    if (!online) return 'wait-online';

    const hasStatus = Number.isFinite(responseCode) && responseCode > 0;
    const retryableStatus = !hasStatus || responseCode === 408 || responseCode === 429 || responseCode >= 500;
    return retryableStatus ? 'retry-network' : 'fallback';
  }

  return 'fallback';
}

export function getNativeHlsRecoveryAction({ mediaErrorCode, attempts = 0, online = true }) {
  if (mediaErrorCode !== 2 || attempts >= 1) return 'fallback';
  return online ? 'retry-network' : 'wait-online';
}

export function createHlsRecoveryController({
  hls,
  networkErrorType,
  mediaErrorType,
  isOnline,
  onFallback,
  addOnlineListener,
  removeOnlineListener,
  schedule = setTimeout,
  cancel = clearTimeout,
}) {
  let active = true;
  let networkRetries = 0;
  let mediaRecoveries = 0;
  let retryTimer = null;
  let offlineTimer = null;
  let waitingForOnline = false;
  let fallbackReported = false;

  const clearTimers = () => {
    if (retryTimer !== null) cancel(retryTimer);
    if (offlineTimer !== null) cancel(offlineTimer);
    retryTimer = null;
    offlineTimer = null;
  };
  const fallback = () => {
    if (!active || fallbackReported) return;
    fallbackReported = true;
    clearTimers();
    removeOnlineListener?.(handleOnline);
    onFallback?.();
  };
  const retryNetwork = () => {
    if (!active) return;
    if (!isOnline()) {
      waitForOnline();
      return;
    }
    waitingForOnline = false;
    if (offlineTimer !== null) cancel(offlineTimer);
    offlineTimer = null;
    try { hls.startLoad(); }
    catch { fallback(); }
  };
  const waitForOnline = () => {
    if (!active || waitingForOnline) return;
    waitingForOnline = true;
    offlineTimer = schedule(() => {
      offlineTimer = null;
      fallback();
    }, HLS_RECOVERY_LIMITS.offlineWaitMs);
  };
  const handleOnline = () => {
    if (waitingForOnline) retryNetwork();
  };
  const handleError = data => {
    if (!active || !data?.fatal) return;
    const action = getHlsRecoveryAction({
      fatal: data.fatal,
      type: data.type,
      networkErrorType,
      mediaErrorType,
      responseCode: data.response?.code,
      online: isOnline(),
      networkRetries,
      mediaRecoveries,
    });
    if (action === 'ignore') return;
    if (action === 'recover-media') {
      mediaRecoveries += 1;
      try { hls.recoverMediaError(); }
      catch { fallback(); }
      return;
    }
    if (action === 'wait-online') {
      networkRetries += 1;
      waitForOnline();
      return;
    }
    if (action === 'retry-network') {
      const delay = HLS_RECOVERY_LIMITS.retryDelaysMs[networkRetries];
      networkRetries += 1;
      if (retryTimer !== null) cancel(retryTimer);
      retryTimer = schedule(() => {
        retryTimer = null;
        retryNetwork();
      }, delay);
      return;
    }
    fallback();
  };

  addOnlineListener?.(handleOnline);
  return {
    handleError,
    cleanup() {
      if (!active) return;
      active = false;
      clearTimers();
      removeOnlineListener?.(handleOnline);
    },
  };
}
