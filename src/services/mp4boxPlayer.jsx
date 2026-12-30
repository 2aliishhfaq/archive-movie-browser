import { useEffect, useRef, useState } from 'react';
import * as MP4Box from 'mp4box';
import { getFmp4RangeChunkBytes, isR2VideoUrl } from './archiveStream.js';

// Larger, 8 MiB byte ranges reduce Worker invocation overhead while remaining
// small enough to avoid buffering an entire movie in the browser.
const SAMPLES = 120;
const MAX_BUFFER_AHEAD_SECONDS = 28;
const KEEP_BUFFER_BEHIND_SECONDS = 25;
const BUFFER_POLL_MS = 250;

async function fetchRangeWithRetry(source, start, end, signal) {
  const maxAttempts = 3;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal.aborted) throw new DOMException('Playback request cancelled', 'AbortError');
    try {
      const response = await fetch(source, {
        headers: { Range: `bytes=${start}-${end}` },
        cache: 'no-store',
        signal
      });
      if (response.status === 206) return response;
      // Retry only transient origin/edge failures; client errors and an origin
      // ignoring Range should fail promptly instead of repeatedly downloading.
      if (![408, 425, 429, 500, 502, 503, 504].includes(response.status) || attempt === maxAttempts - 1) {
        throw new Error(`MP4 range request failed: HTTP ${response.status}`);
      }
      lastError = new Error(`Transient MP4 range response: HTTP ${response.status}`);
      try { await response.body?.cancel(); } catch {}
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') throw error;
      lastError = error;
      if (attempt === maxAttempts - 1) throw error;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 250 * (2 ** attempt));
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Playback request cancelled', 'AbortError')); }, { once: true });
    });
  }
  throw lastError || new Error('MP4 range request exhausted retries');
}

export function MP4BoxPlayer({ source, poster, videoRef, onTimeUpdate, onPause, onSeeked, onEnded, onReady, onWaiting, onStalled, onError, onLoadedMetadata, onLoadedData, onCanPlay, onPlaying }) {
  const internalRef = useRef(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const callbacks = useRef({ onReady, onError });
  callbacks.current = { onReady, onError };

  const directR2 = isR2VideoUrl(source);
  useEffect(() => {
    const video = videoRef?.current || internalRef.current;
    if (directR2) {
      if (!video || !source) return;
      video.src = source;
      video.load();
      video.play().catch(error => { if (error?.name === 'NotAllowedError') setAutoplayBlocked(true); else callbacks.current.onError?.(error); });
      callbacks.current.onReady?.();
      return () => { video.pause(); video.removeAttribute('src'); video.load(); };
    }
    if (!video || !source) return;
    let alive = true, file, ms, url, ready = false, size = null;
    const fetchController = new AbortController();
    let activeRangeController = null, requestedSeekOffset = null, nextRangeIsSeekStart = false;
    setAutoplayBlocked(false);
    const sbs = new Map(), queues = new Map(), listeners = [];
    const fail = error => { if (alive) callbacks.current.onError?.(error); };
    const trimBuffer = sb => {
      if (sb.updating) return false;
      const cutoff = video.currentTime - KEEP_BUFFER_BEHIND_SECONDS;
      if (cutoff <= 0) return false;
      for (let i = 0; i < sb.buffered.length; i += 1) {
        const start = sb.buffered.start(i), end = sb.buffered.end(i);
        if (end <= cutoff) { sb.remove(start, end); return true; }
        if (start < cutoff && end > cutoff) { sb.remove(start, cutoff); return true; }
      }
      return false;
    };
    const pump = sb => {
      const q = queues.get(sb);
      if (sb.updating) return;
      if (trimBuffer(sb)) return;
      if (q?.length) {
        const data = q.shift();
        try {
          sb.appendBuffer(data);
        } catch (error) {
          if (error?.name === 'QuotaExceededError') {
            q.unshift(data);
            const cutoff = video.currentTime - 8;
            for (let i = 0; i < sb.buffered.length; i += 1) {
              const start = sb.buffered.start(i), end = sb.buffered.end(i);
              if (start < cutoff) {
                try { sb.remove(start, Math.min(end, cutoff)); return; } catch {}
              }
            }
          }
          fail(error);
        }
      }
    };
    const trimOnTimeUpdate = () => {
      for (const sb of new Set(sbs.values())) pump(sb);
    };
    video.addEventListener('timeupdate', trimOnTimeUpdate);
    listeners.push(() => video.removeEventListener('timeupdate', trimOnTimeUpdate));
    const isTimeBuffered = time => {
      for (const sb of new Set(sbs.values())) {
        for (let i = 0; i < sb.buffered.length; i += 1) {
          if (time >= sb.buffered.start(i) && time < sb.buffered.end(i) - 0.05) return true;
        }
      }
      return false;
    };
    const onSeeking = () => {
      if (!alive || !ready || !file?.moov || isTimeBuffered(video.currentTime)) return;
      try {
        const seek = file.seek(video.currentTime, true);
        if (!Number.isFinite(seek?.offset)) return;
        requestedSeekOffset = seek.offset;
        nextRangeIsSeekStart = true;
        activeRangeController?.abort(new DOMException('Superseded by a media seek', 'AbortError'));
      } catch (error) { fail(error); }
    };
    video.addEventListener('seeking', onSeeking);
    listeners.push(() => video.removeEventListener('seeking', onSeeking));
    const bufferedAhead = () => {
      const time = video.currentTime;
      for (const sb of new Set(sbs.values())) {
        for (let i = 0; i < sb.buffered.length; i += 1) {
          if (time >= sb.buffered.start(i) - 0.1 && time <= sb.buffered.end(i) + 0.1)
            return Math.max(0, sb.buffered.end(i) - time);
        }
      }
      return 0;
    };
    const waitForBufferCapacity = async () => {
      while (alive && bufferedAhead() > MAX_BUFFER_AHEAD_SECONDS)
        await new Promise(resolve => setTimeout(resolve, BUFFER_POLL_MS));
    };
    const readyTracks = info => {
      if (!alive || ready) return;
      const tracks = (info.tracks || []).filter(t => ['video','audio'].includes(t.type) && t.codec);
      if (!tracks.length) throw Error('MP4Box found no supported audio/video tracks');
      const codecs = tracks.map(t => t.codec).join(',');
      const mime = `${tracks.some(t => t.type === 'video') ? 'video' : 'audio'}/mp4; codecs="${codecs}"`;
      if (!MediaSource.isTypeSupported(mime)) throw Error('Unsupported MSE codec: ' + mime);
      // Set a finite duration before the init segment starts updating the
      // SourceBuffer; otherwise its first updateend can immediately append media
      // and leave the MSE duration at Infinity (live-like timeline).
      if (Number.isFinite(info.duration) && info.timescale > 0 && ms.readyState === 'open') {
        try { ms.duration = info.duration / info.timescale; } catch {}
      }
      const sb = ms.addSourceBuffer(mime), q = [];
      queues.set(sb, q);
      const update = () => pump(sb);
      sb.addEventListener('updateend', update);
      listeners.push(() => sb.removeEventListener('updateend', update));
      for (const t of tracks) {
        sbs.set(t.id, sb);
        file.setSegmentOptions(t.id, sb, { nbSamples: SAMPLES, rapAlignement: true });
      }
      file.onSegment = (id, user, data) => {
        if (alive && queues.has(user)) { queues.get(user).push(data); pump(user); }
      };
      const init = file.initializeSegmentation();
      q.push(init.buffer); pump(sb);
      ready = true;
      // Start segmentation synchronously inside MP4Box's onReady callback.
      // Deferring start to a microtask can miss samples already parsed from the
      // first Range buffer, leaving MSE with an init segment but no media data.
      file.start();
      video.play().catch(error => {
        if (!alive) return;
        if (error?.name === 'NotAllowedError') setAutoplayBlocked(true);
        else callbacks.current.onError?.(error);
      });
      callbacks.current.onReady?.();
    };
    const drain = () => Promise.all([...new Set(sbs.values())].map(sb => new Promise(resolve => {
      const check = () => {
        if (!alive || (!sb.updating && queues.get(sb)?.length === 0)) { resolve(); return; }
        sb.addEventListener('updateend', check, { once: true });
      };
      check();
    })));
    const load = async () => {
      let offset = 0;
      while (alive && (size === null || offset < size)) {
        if (offset > 0) {
          await drain();
          await waitForBufferCapacity();
        }
        if (requestedSeekOffset !== null) {
          offset = requestedSeekOffset;
          requestedSeekOffset = null;
          nextRangeIsSeekStart = true;
        }
        const rangeBytes = getFmp4RangeChunkBytes(offset, nextRangeIsSeekStart);
        nextRangeIsSeekStart = false;
        const end = size === null ? offset + rangeBytes - 1 : Math.min(offset + rangeBytes - 1, size - 1);
        const rangeController = new AbortController();
        activeRangeController = rangeController;
        const relayAbort = () => rangeController.abort(fetchController.signal.reason);
        fetchController.signal.addEventListener('abort', relayAbort, { once: true });
        try {
          const res = await fetchRangeWithRetry(source, offset, end, rangeController.signal);
          if (res.status !== 206) throw Error('MP4 range fetch expected 206, got ' + res.status);
          const match = res.headers.get('content-range')?.match(/\/(\d+)$/);
          if (match) size = Number(match[1]);
          const data = await res.arrayBuffer();
          if (!alive || !data.byteLength) break;
          data.fileStart = offset; file.appendBuffer(data); offset += data.byteLength;
        } catch (error) {
          if (alive && error?.name === 'AbortError' && requestedSeekOffset !== null) {
            offset = requestedSeekOffset;
            requestedSeekOffset = null;
            nextRangeIsSeekStart = true;
            continue;
          }
          throw error;
        } finally {
          fetchController.signal.removeEventListener('abort', relayAbort);
          if (activeRangeController === rangeController) activeRangeController = null;
        }
      }
      if (alive) {
        file.flush();
        const finish = () => {
          if (!alive || ms.readyState !== 'open') return;
          if ([...sbs.values()].some(sb => sb.updating)) { setTimeout(finish, 80); return; }
          try { ms.endOfStream(); } catch {}
        };
        finish();
      }
    };
    try {
      if (!('MediaSource' in window) || typeof MediaSource.isTypeSupported !== 'function') throw Error('Media Source Extensions are unavailable');
      ms = new MediaSource(); url = URL.createObjectURL(ms); video.src = url; video.load();
      file = MP4Box.createFile(false); file.onError = fail; file.onReady = readyTracks;
      ms.addEventListener('sourceopen', () => load().catch(fail), { once: true });
    } catch (e) { fail(e); }
    return () => {
      alive = false; fetchController.abort(); activeRangeController?.abort(); listeners.forEach(fn => fn());
      try { file?.stop(); } catch {}
      try { if (ms?.readyState === 'open') ms.endOfStream(); } catch {}
      video.pause(); video.removeAttribute('src'); video.load();
      if (url) URL.revokeObjectURL(url);
      sbs.clear(); queues.clear();
    };
  }, [source, videoRef, directR2]);

  return <>
    <video ref={videoRef || internalRef} controls autoPlay playsInline preload="metadata" poster={poster || undefined}
      onTimeUpdate={onTimeUpdate} onPause={onPause} onSeeked={onSeeked} onEnded={onEnded}
      onWaiting={onWaiting} onStalled={onStalled} onLoadedMetadata={onLoadedMetadata}
      onLoadedData={onLoadedData} onCanPlay={onCanPlay} onPlaying={event => { setAutoplayBlocked(false); onPlaying?.(event); }}
      onError={event => callbacks.current.onError?.(event.currentTarget.error || new Error("MSE media element error"))} />
    {autoplayBlocked && <div className="player-tap-to-play" role="status">
      <button type="button" onClick={() => {
        const target = videoRef?.current || internalRef.current;
        target?.play().then(() => setAutoplayBlocked(false)).catch(error => {
          if (error?.name !== 'NotAllowedError') callbacks.current.onError?.(error);
        });
      }}>▶ PLAY VIDEO</button>
      <small>Tap to start playback with sound.</small>
    </div>}
  </>;
}
