import test from 'node:test';
import assert from 'node:assert/strict';
import { HLS_PLAYBACK_CONFIG } from './hlsPlayback.js';

test('keeps HLS forward and back buffers bounded for low-memory devices', () => {
  assert.equal(HLS_PLAYBACK_CONFIG.maxBufferLength, 20);
  assert.equal(HLS_PLAYBACK_CONFIG.maxMaxBufferLength, 30);
  assert.equal(HLS_PLAYBACK_CONFIG.maxBufferSize, 30 * 1000 * 1000);
  assert.equal(HLS_PLAYBACK_CONFIG.backBufferLength, 10);
  assert.ok(HLS_PLAYBACK_CONFIG.maxBufferLength <= HLS_PLAYBACK_CONFIG.maxMaxBufferLength);
  assert.ok(HLS_PLAYBACK_CONFIG.maxBufferSize <= 32 * 1000 * 1000);
});

test('keeps TV-friendly HLS compatibility settings and avoids low-latency live buffering', () => {
  assert.equal(HLS_PLAYBACK_CONFIG.enableWorker, true);
  assert.equal(HLS_PLAYBACK_CONFIG.lowLatencyMode, false);
  assert.equal(HLS_PLAYBACK_CONFIG.capLevelToPlayerSize, true);
  assert.equal(HLS_PLAYBACK_CONFIG.maxBufferHole, 0.5);
  assert.equal(Object.isFrozen(HLS_PLAYBACK_CONFIG), true);
});
