// Keep recovery bounded: a bad manifest or unsupported stream must reach the
// existing Archive fallback instead of looping forever.
export const HLS_RECOVERY_LIMITS = Object.freeze({
  networkRetries: 2,
  mediaRecoveries: 1,
  retryDelaysMs: Object.freeze([1000, 3000]),
  offlineWaitMs: 30000,
  scriptLoadTimeoutMs: 12000,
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
