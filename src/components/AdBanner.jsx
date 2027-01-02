import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const NATIVE_BANNER_CONTAINER = 'container-58e04f4bf1f5bb00db9df46d9d7008b3';
const debug = () => new URLSearchParams(window.location.search).get('debug') === '1';

export default function AdBanner({ inModal = false }) {
  const frameRef = useRef(null);
  const [host] = useState(() => document.createElement('div'));
  const [target, setTarget] = useState(null);
  const [blocked, setBlocked] = useState(false);
  const srcDoc = useMemo(() => '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="referrer" content="strict-origin-when-cross-origin">' +
    '<style>html,body{margin:0;padding:0;width:100%;min-height:100%;overflow:hidden;background:transparent}body{display:flex;justify-content:center}#' +
    NATIVE_BANNER_CONTAINER + '{width:100%;max-width:100%;min-height:90px;overflow:hidden}iframe,img,ins,div{max-width:100%!important;box-sizing:border-box}</style>' +
    '</head><body><div id="' + NATIVE_BANNER_CONTAINER + '"></div>' +
    '<script src="/adsterra-native-frame.js" defer></script></body></html>', []);

  useEffect(() => {
    const anchorId = inModal ? 'adsterra-banner-modal-anchor' : 'adsterra-banner-browse-anchor';
    const nextTarget = document.getElementById(anchorId);
    if (nextTarget) setTarget(nextTarget);
  }, [inModal]);

  useEffect(() => {
    if (!target) return undefined;
    target.appendChild(host);
    return () => {
      if (host.parentNode === target) target.removeChild(host);
    };
  }, [host, target]);

  useEffect(() => {
    if (debug()) console.info('[ReelBox ads] Native Banner canonical slot mounted', { zone: NATIVE_BANNER_CONTAINER.slice(10) });
    const onMessage = event => {
      if (event.source !== frameRef.current?.contentWindow || event.origin !== window.location.origin) return;
      if (event.data?.type === 'reelbox-adsterra-resize') {
        const height = Math.min(400, Math.max(90, Number(event.data.height) || 90));
        frameRef.current.style.height = height + 'px';
      } else if (event.data?.type === 'reelbox-adsterra-script-load') {
        if (debug()) console.info('[ReelBox ads] Native Banner script load event; impression is provider-controlled');
      } else if (event.data?.type === 'reelbox-adsterra-script-error') {
        setBlocked(true);
        if (debug()) console.warn('[ReelBox ads] Native Banner script error (HTTP status is not exposed to script.onerror)', event.data);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  return createPortal(<aside className={inModal ? 'ad-banner ad-banner-modal' : 'ad-banner ad-banner-footer'} aria-label="Advertisement">
    <span className="ad-banner-label">ADVERTISEMENT</span>
    <div className="ad-banner-slot" data-adsterra-canonical-slot="true">
      <iframe ref={frameRef} title="Advertisement" srcDoc={srcDoc} loading="eager"
        referrerPolicy="strict-origin-when-cross-origin"
        onError={() => {
          setBlocked(true);
          if (debug()) console.warn('[ReelBox ads] Native Banner isolated frame failed to load');
        }}
        data-ad-blocked={blocked ? 'true' : 'false'} />
    </div>
  </aside>, host);
}
