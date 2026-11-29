// Keep HLS.js' media buffers bounded on low-memory phones and Smart TV browsers.
// Buffer sizes are limits, not prefetch targets; playback still fetches on demand.
export const HLS_PLAYBACK_CONFIG = Object.freeze({
  enableWorker: true,
  lowLatencyMode: false,
  capLevelToPlayerSize: true,
  maxBufferLength: 20,
  maxMaxBufferLength: 30,
  maxBufferSize: 30 * 1000 * 1000,
  backBufferLength: 10,
  maxBufferHole: 0.5,
});
