import React, { useEffect, useState } from 'react';

const scriptUrl = import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL;
const containerId = import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID || 'reelbox-adsterra-banner-slot';

export default function AdBanner({ className = '' }) {
  const isModalSlot = className.split(/\\s+/).includes('ad-banner-modal');
  const slotId = isModalSlot ? containerId + '-modal' : containerId;
  const [empty, setEmpty] = useState(false);

  useEffect(() => {
    const slot = document.getElementById(slotId);
    if (!slot || !scriptUrl) return;

    const registry = window.__REELBOX_BANNER_SLOTS__ ||
      (window.__REELBOX_BANNER_SLOTS__ = new Set());
    if (registry.has(slotId)) return;

    const existing = document.querySelector(
      'script[data-reelbox-banner-slot="' + slotId + '"]'
    );
    if (existing) {
      registry.add(slotId);
      return;
    }

    // Keep the slot and its script registered for the page lifetime. React
    // StrictMode and SPA view changes must not remove/reinject an ad placement.
    registry.add(slotId);
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.defer = true;
    script.setAttribute('data-cfasync', 'false');
    script.dataset.reelboxAdsterra = 'display-banner';
    script.dataset.reelboxBannerSlot = slotId;
    script.onerror = () => {
      const hasPayload = slot.childElementCount > 0 ||
        Boolean(slot.querySelector('iframe, ins, img, a, [data-ad]')) ||
        Array.from(slot.parentElement?.children || []).some(element =>
          element !== slot && element !== script &&
          (element.matches?.('iframe, ins, img, a, [data-ad]') ||
            element.querySelector?.('iframe, ins, img, a, [data-ad]'))
        );
      if (!hasPayload) {
        setEmpty(true);
        const debug = new URLSearchParams(window.location.search).get('debug') === '1';
        if (debug) console.info('[ReelBox ads] banner collapsed after script error', { slot: slotId });
      }
    };
    slot.parentElement?.insertBefore(script, slot);
  }, [slotId]);

  return <aside className={['ad-banner', className, empty ? 'is-empty' : ''].filter(Boolean).join(' ')} aria-label="Advertisement" aria-hidden={empty}>
    <span className="ad-banner-label">ADVERTISEMENT</span>
    <div id={slotId} className="ad-banner-slot" />
  </aside>;
}
