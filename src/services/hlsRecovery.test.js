import test from 'node:test';
import assert from 'node:assert/strict';
import { getHlsRecoveryAction, getNativeHlsRecoveryAction, HLS_RECOVERY_LIMITS } from './hlsRecovery.js';

const types = { network: 'networkError', media: 'mediaError' };

 test('ignores non-fatal HLS errors because hls.js is already handling them', () => {
  assert.equal(getHlsRecoveryAction({ fatal: false, type: types.network }), 'ignore');
});

test('retries transient network errors at most twice', () => {
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, responseCode: 503, networkRetries: 0 }), 'retry-network');
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, responseCode: 0, networkRetries: 1 }), 'retry-network');
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, responseCode: 503, networkRetries: 2 }), 'fallback');
});

test('waits for connectivity instead of retrying while offline', () => {
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, online: false, networkRetries: 0 }), 'wait-online');
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, online: false, networkRetries: 2 }), 'fallback');
});

test('does not retry permanent HTTP client errors', () => {
  for (const responseCode of [400, 401, 403, 404, 410]) {
    assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, responseCode }), 'fallback');
  }
});

test('retries timeout, rate-limit and server errors', () => {
  for (const responseCode of [408, 429, 500, 502, 503, 504]) {
    assert.equal(getHlsRecoveryAction({ fatal: true, type: types.network, networkErrorType: types.network, mediaErrorType: types.media, responseCode }), 'retry-network');
  }
});

test('attempts media recovery only once', () => {
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.media, networkErrorType: types.network, mediaErrorType: types.media }), 'recover-media');
  assert.equal(getHlsRecoveryAction({ fatal: true, type: types.media, networkErrorType: types.network, mediaErrorType: types.media, mediaRecoveries: 1 }), 'fallback');
});

test('unknown fatal HLS errors use the existing fallback', () => {
  assert.equal(getHlsRecoveryAction({ fatal: true, type: 'other', networkErrorType: types.network, mediaErrorType: types.media }), 'fallback');
});

test('recovery budgets and timers stay deliberately bounded', () => {
  assert.equal(HLS_RECOVERY_LIMITS.networkRetries, 2);
  assert.equal(HLS_RECOVERY_LIMITS.mediaRecoveries, 1);
  assert.deepEqual(HLS_RECOVERY_LIMITS.retryDelaysMs, [1000, 3000]);
  assert.equal(HLS_RECOVERY_LIMITS.offlineWaitMs, 30000);
  assert.equal(HLS_RECOVERY_LIMITS.scriptLoadTimeoutMs, 12000);
});

test('native HLS retries one network error and waits for connectivity when offline', () => {
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 2, online: true }), 'retry-network');
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 2, online: false }), 'wait-online');
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 2, attempts: 1 }), 'fallback');
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 3 }), 'fallback');
});
