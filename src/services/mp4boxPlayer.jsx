import { useEffect, useRef } from 'react';
import * as MP4Box from 'mp4box';

const CHUNK = 1024 * 1024;
const SAMPLES = 120;

export function MP4BoxPlayer({ source, poster, videoRef, onTimeUpdate, onPause, onSeeked, onEnded, onReady, onWaiting, onStalled, onError, onLoadedMetadata }) {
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
      for (const t of tracks) {
        const mime = `${t.type}/mp4; codecs="${t.codec}"`;
        if (!MediaSource.isTypeSupported(mime)) throw Error('Unsupported MSE codec: ' + mime);
        const sb = ms.addSourceBuffer(mime), q = [];
        sbs.set(t.id, sb); queues.set(sb, q);
        const update = () => pump(sb);
        sb.addEventListener('updateend', update); listeners.push(() => sb.removeEventListener('updateend', update));
        file.setSegmentOptions(t.id, sb, { nbSamples: SAMPLES, rapAlignement: true });
      }
      file.onSegment = (id, sb, data) => { if (alive && queues.has(sb)) { queues.get(sb).push(data); pump(sb); } };
      for (const init of file.initializeSegmentation('per-track')) {
        const sb = sbs.get(init.id);
        if (sb) { queues.get(sb).push(init.buffer); pump(sb); }
      }
      if (Number.isFinite(info.duration) && info.timescale > 0) ms.duration = info.duration / info.timescale;
      ready = true; file.start();
      video.play().catch(() => {});
      callbacks.current.onReady?.();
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
      if (!('MediaSource' in window) || !MediaSource.isTypeSupported('video/mp4')) throw Error('MSE MP4 is unavailable');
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
    onWaiting={onWaiting} onStalled={onStalled} onLoadedMetadata={onLoadedMetadata} />;
}
