import React, { useEffect, useRef } from 'react';

const scriptUrl = import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL;
const containerId = import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID || 'reelbox-adsterra-banner-slot';

export default function AdBanner({ className = '' }) {
  const slotRef = useRef(null);
  useEffect(() => {
    const slot = slotRef.current;
    if (!slot || !scriptUrl || !containerId) return undefined;
    let cancelled = false;
    let timer;
    let attempts = 0;
    const load = () => {
      if (cancelled || document.querySelector('script[data-reelbox-adsterra="display-banner"]')) return;
      try {
        const script = document.createElement('script');
        script.src = scriptUrl;
        script.async = true;
        script.defer = true;
        script.setAttribute('data-cfasync', 'false');
        script.dataset.reelboxAdsterra = 'display-banner';
        script.onerror = () => {
          script.remove();
          if (!cancelled && attempts < 1) {
            attempts += 1;
            timer = window.setTimeout(load, 4000);
          }
        };
        slot.parentElement.insertBefore(script, slot);
      } catch { /* Third-party code is optional. */ }
    };
    timer = window.setTimeout(() => {
      if ('requestIdleCallback' in window) window.requestIdleCallback(load, { timeout: 3000 });
      else load();
    }, 1800);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, []);
  if (!scriptUrl) return null;
  return <aside className={`ad-banner ${className}`} aria-label="Advertisement">
    <span className="ad-banner-label">ADVERTISEMENT</span>
    <div id={containerId} className="ad-banner-slot" ref={slotRef} />
  </aside>;
}
