import React, { useEffect, useRef, useState } from 'react';

const scriptUrl = import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL;
const containerId = import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID || 'reelbox-adsterra-banner-slot';

export default function AdBanner({ className = '' }) {
  const slotId = containerId;
  const slotRef = useRef(null);
  const [empty, setEmpty] = useState(false);

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot || !scriptUrl || !slotId) return undefined;
    let cancelled = false;
    let timer = null;
    let idleHandle = null;
    const debug = new URLSearchParams(window.location.search).get('debug') === '1';
    const log = (message, details) => { if (debug) console.info('[ReelBox ads]', message, details || ''); };
    const registry = window.__REELBOX_BANNER_SLOTS__ || (window.__REELBOX_BANNER_SLOTS__ = new Set());
    if (registry.has(slotId) || document.querySelector('script[data-reelbox-adsterra="display-banner"]')) return undefined;
    registry.add(slotId);

    const collapseIfEmpty = () => {
      if (cancelled) return;
      const filled = slot.children.length > 0 || Boolean(slot.querySelector('iframe, ins, img, a, [data-ad]'));
      if (!filled) {
        setEmpty(true);
        log('banner collapsed: empty or blocked slot', { slot: slotId });
      }
    };
    const load = () => {
      if (cancelled || document.querySelector('script[data-reelbox-adsterra="display-banner"]')) return;
      try {
        const script = document.createElement('script');
        script.src = scriptUrl;
        script.async = true;
        script.defer = true;
        script.setAttribute('data-cfasync', 'false');
        script.dataset.reelboxAdsterra = 'display-banner';
        script.dataset.reelboxBannerSlot = slotId;
        script.onerror = () => {
          log('banner blocked or HTTP 403', { slot: slotId });
          script.remove();
          collapseIfEmpty();
        };
        slot.parentElement?.insertBefore(script, slot);
        log('banner slot mounted', { slot: slotId });
        timer = window.setTimeout(collapseIfEmpty, 12000);
      } catch (error) {
        log('banner mount failed', { slot: slotId, name: error?.name || 'Error' });
        collapseIfEmpty();
      }
    };

    timer = window.setTimeout(() => {
      if ('requestIdleCallback' in window) idleHandle = window.requestIdleCallback(load, { timeout: 3000 });
      else load();
    }, 1800);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      if (idleHandle !== null && 'cancelIdleCallback' in window) window.cancelIdleCallback(idleHandle);
      registry.delete(slotId);
      document.querySelector('script[data-reelbox-banner-slot="' + slotId + '"]')?.remove();
    };
  }, [slotId]);

  if (!scriptUrl) return null;
  return <aside className={['ad-banner', className, empty ? 'is-empty' : ''].filter(Boolean).join(' ')} aria-label="Advertisement" aria-hidden={empty}>
    <span className="ad-banner-label">ADVERTISEMENT</span>
    <div id={slotId} className="ad-banner-slot" ref={slotRef} />
  </aside>;
}
