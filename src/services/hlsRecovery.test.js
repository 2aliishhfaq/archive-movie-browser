import test from 'node:test';
import assert from 'node:assert/strict';
import { createHlsRecoveryController, getHlsRecoveryAction, getNativeHlsRecoveryAction, HLS_RECOVERY_LIMITS } from './hlsRecovery.js';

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
  assert.equal(HLS_RECOVERY_LIMITS.startupTimeoutMs, 45000);
});

test('native HLS retries one network error and waits for connectivity when offline', () => {
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 2, online: true }), 'retry-network');
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 2, online: false }), 'wait-online');
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 2, attempts: 1 }), 'fallback');
  assert.equal(getNativeHlsRecoveryAction({ mediaErrorCode: 3 }), 'fallback');
});


function makeRecoveryHarness({ online = true } = {}) {
  let isOnline = online;
  let nextTimerId = 1;
  const timers = new Map();
  const listeners = new Set();
  const calls = { startLoad: 0, recoverMediaError: 0, fallback: 0 };
  const hls = {
    startLoad() { calls.startLoad += 1; },
    recoverMediaError() { calls.recoverMediaError += 1; },
  };
  const controller = createHlsRecoveryController({
    hls,
    networkErrorType: types.network,
    mediaErrorType: types.media,
    isOnline: () => isOnline,
    onFallback: () => { calls.fallback += 1; },
    addOnlineListener: listener => listeners.add(listener),
    removeOnlineListener: listener => listeners.delete(listener),
    schedule: (callback, delay) => { const id = nextTimerId++; timers.set(id, { callback, delay }); return id; },
    cancel: id => timers.delete(id),
  });
  return {
    calls, timers, listeners, controller,
    setOnline(value) { isOnline = value; for (const listener of [...listeners]) listener(); },
    runTimer(id) { const timer = timers.get(id); if (!timer) return; timers.delete(id); timer.callback(); },
    runNextTimer() { const [id] = timers.keys(); if (id !== undefined) this.runTimer(id); },
  };
}

const fatalNetwork = (responseCode = 503) => ({ fatal: true, type: types.network, response: { code: responseCode } });
const fatalMedia = () => ({ fatal: true, type: types.media });

test('controller retries transient network failures twice, then falls back once', () => {
  const h = makeRecoveryHarness();
  h.controller.handleError(fatalNetwork(503));
  assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [1000]);
  h.runNextTimer();
  assert.equal(h.calls.startLoad, 1);
  h.controller.handleError(fatalNetwork(502));
  assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [3000]);
  h.runNextTimer();
  assert.equal(h.calls.startLoad, 2);
  h.controller.handleError(fatalNetwork(503));
  assert.equal(h.calls.fallback, 1);
  h.controller.handleError(fatalNetwork(503));
  assert.equal(h.calls.fallback, 1);
});

test('controller waits for online and cancels its offline deadline after reconnecting', () => {
  const h = makeRecoveryHarness({ online: false });
  h.controller.handleError(fatalNetwork(0));
  assert.equal(h.calls.startLoad, 0);
  assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [HLS_RECOVERY_LIMITS.offlineWaitMs]);
  h.setOnline(true);
  assert.equal(h.calls.startLoad, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.fallback, 0);
});

test('controller falls back after offline wait expires', () => {
  const h = makeRecoveryHarness({ online: false });
  h.controller.handleError(fatalNetwork(0));
  h.runNextTimer();
  assert.equal(h.calls.fallback, 1);
  assert.equal(h.listeners.size, 0);
});

test('controller recovers one media error and falls back on a repeated fatal media error', () => {
  const h = makeRecoveryHarness();
  h.controller.handleError(fatalMedia());
  assert.equal(h.calls.recoverMediaError, 1);
  h.controller.handleError(fatalMedia());
  assert.equal(h.calls.recoverMediaError, 1);
  assert.equal(h.calls.fallback, 1);
});

test('controller immediately falls back on permanent HTTP errors and unknown fatal errors', () => {
  const h = makeRecoveryHarness();
  h.controller.handleError(fatalNetwork(404));
  assert.equal(h.calls.fallback, 1);
  const other = makeRecoveryHarness();
  other.controller.handleError({ fatal: true, type: 'other' });
  assert.equal(other.calls.fallback, 1);
});

test('controller cleanup cancels pending retries and ignores late events', () => {
  const h = makeRecoveryHarness();
  h.controller.handleError(fatalNetwork(503));
  h.controller.cleanup();
  assert.equal(h.timers.size, 0);
  assert.equal(h.listeners.size, 0);
  h.controller.handleError(fatalNetwork(503));
  assert.equal(h.calls.startLoad, 0);
  assert.equal(h.calls.fallback, 0);
});

test('controller falls back if the HLS loader throws during a bounded retry', () => {
  const h = makeRecoveryHarness();
  h.controller.cleanup();
  const throwing = createHlsRecoveryController({
    hls: { startLoad() { throw new Error('loader unavailable'); } },
    networkErrorType: types.network, mediaErrorType: types.media,
    isOnline: () => true, onFallback: () => { h.calls.fallback += 1; },
    schedule: (callback) => { callback(); return 1; }, cancel: () => {},
  });
  throwing.handleError(fatalNetwork(503));
  assert.equal(h.calls.fallback, 1);
});
