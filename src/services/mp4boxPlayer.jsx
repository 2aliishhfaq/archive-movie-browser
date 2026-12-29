import { useEffect, useRef } from 'react';
import * as MP4Box from 'mp4box';

const CHUNK = 1024 * 1024;
const SAMPLES = 120;

export function MP4BoxPlayer({ source, poster, videoRef, onTimeUpdate, onPause, onSeeked, onEnded, onReady, onWaiting, onStalled, onError, onLoadedMetadata, onLoadedData, onCanPlay, onPlaying }) {
  const internalRef = useRef(null);
  const callbacks = useRef({ onReady, onError });
  callbacks.current = { onReady, onError };

  useEffect(() => {
    const video = videoRef?.current || internalRef.current;
    if (!video || !source) return;
    let alive = true, file, ms, url, ready = false, size = null;
    const sbs = new Map(), queues = new Map(), listeners = [];
    const fail = error => { if (alive) callbacks.current.onError?.(error); };
    const pump = sb => {
      const q = queues.get(sb);
      if (!sb.updating && q?.length) {
        try { sb.appendBuffer(q.shift()); } catch (e) { fail(e); }
      }
    };
    const readyTracks = info => {
      if (!alive || ready) return;
      const tracks = (info.tracks || []).filter(t => ['video','audio'].includes(t.type) && t.codec);
      if (!tracks.length) throw Error('MP4Box found no supported audio/video tracks');
      const codecs = tracks.map(t => t.codec).join(',');
      const mime = `${tracks.some(t => t.type === 'video') ? 'video' : 'audio'}/mp4; codecs="${codecs}"`;
      if (!MediaSource.isTypeSupported(mime)) throw Error('Unsupported MSE codec: ' + mime);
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
      if (Number.isFinite(info.duration) && info.timescale > 0) {
        sb.addEventListener('updateend', () => {
          if (alive && ms.readyState === 'open' && !sb.updating) {
            try { ms.duration = info.duration / info.timescale; } catch {}
          }
        }, { once: true });
      }
      ready = true;
      queueMicrotask(() => {
        if (!alive) return;
        file.start();
        video.play().catch(() => {});
        callbacks.current.onReady?.();
      });
    };
    const drain = () => Promise.all([...sbs.values()].map(sb => new Promise(resolve => {
      const check = () => {
        if (!alive || (!sb.updating && queues.get(sb)?.length === 0)) { resolve(); return; }
        sb.addEventListener('updateend', check, { once: true });
      };
      check();
    })));
    const load = async () => {
      let offset = 0;
      while (alive && (size === null || offset < size)) {
        if (offset > 0) await drain();
        const end = size === null ? offset + CHUNK - 1 : Math.min(offset + CHUNK - 1, size - 1);
        const res = await fetch(source, { headers: { Range: `bytes=${offset}-${end}` }, cache: 'no-store' });
        if (res.status !== 206) throw Error('MP4 range fetch expected 206, got ' + res.status);
        const match = res.headers.get('content-range')?.match(/\/(\d+)$/);
        if (match) size = Number(match[1]);
        const data = await res.arrayBuffer();
        if (!alive || !data.byteLength) break;
        data.fileStart = offset; file.appendBuffer(data); offset += data.byteLength;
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
      alive = false; listeners.forEach(fn => fn());
      try { file?.stop(); } catch {}
      try { if (ms?.readyState === 'open') ms.endOfStream(); } catch {}
      video.pause(); video.removeAttribute('src'); video.load();
      if (url) URL.revokeObjectURL(url);
      sbs.clear(); queues.clear();
    };
  }, [source, videoRef]);

  return <video ref={videoRef || internalRef} controls autoPlay playsInline preload="metadata" poster={poster || undefined}
    onTimeUpdate={onTimeUpdate} onPause={onPause} onSeeked={onSeeked} onEnded={onEnded}
    onWaiting={onWaiting} onStalled={onStalled} onLoadedMetadata={onLoadedMetadata}
    onLoadedData={onLoadedData} onCanPlay={onCanPlay} onPlaying={onPlaying}
    onError={event => callbacks.current.onError?.(event.currentTarget.error || new Error("MSE media element error"))} />;
}
