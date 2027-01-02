import React, { useEffect, useMemo, useRef, useState } from 'react';

const bannerZones = {
  modal: {
    scriptUrl: import.meta.env.VITE_ADSTERRA_NATIVE_BANNER_MODAL_SCRIPT_URL,
    containerId: import.meta.env.VITE_ADSTERRA_NATIVE_BANNER_MODAL_CONTAINER_ID,
  },
  // Existing NativeBanner_1 zone is retained for one placement only.
  footer: {
    scriptUrl: import.meta.env.VITE_ADSTERRA_NATIVE_BANNER_FOOTER_SCRIPT_URL || import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL,
    containerId: import.meta.env.VITE_ADSTERRA_NATIVE_BANNER_FOOTER_CONTAINER_ID || import.meta.env.VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID,
  },
};

function parseShelfZones(value) {
  try {
    const zones = JSON.parse(value || '[]');
    if (!Array.isArray(zones)) return [];
    const placements = new Set();
    const containers = new Set();
    return zones.filter(zone => {
      const valid = typeof zone?.placement === 'string' &&
        /^shelf-\d+$/.test(zone.placement) &&
        typeof zone?.scriptUrl === 'string' &&
        typeof zone?.containerId === 'string' &&
        zone.containerId.startsWith('container-');
      if (!valid || placements.has(zone.placement) || containers.has(zone.containerId)) return false;
      placements.add(zone.placement);
      containers.add(zone.containerId);
      return true;
    });
  } catch {
    return [];
  }
}

const shelfZones = parseShelfZones(import.meta.env.VITE_ADSTERRA_NATIVE_BANNER_SHELF_ZONES_JSON);

function getZoneConfig(placement) {
  const zone = placement.startsWith('shelf-')
    ? shelfZones.find(item => item.placement === placement)
    : bannerZones[placement === 'modal' ? 'modal' : 'footer'];
  if (!zone) return null;
  if (placement !== 'footer' && zone.containerId === bannerZones.footer.containerId) return null;
  if (placement !== 'modal' && zone.containerId === bannerZones.modal.containerId) return null;
  return zone;
}
const debug = () => new URLSearchParams(window.location.search).get('debug') === '1';

function escapeAttribute(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export default function AdBanner({ className = '', placement = 'footer' }) {
  const frameRef = useRef(null);
  const [empty, setEmpty] = useState(false);
  const slotId = 'reelbox-adsterra-' + placement.replace(/[^a-z0-9_-]/gi, '-');
  const zoneConfig = getZoneConfig(placement);
  const scriptUrl = zoneConfig?.scriptUrl;
  const containerId = zoneConfig?.containerId;
  const frameHeight = placement === 'modal' ? 90 : 250;

  const srcDoc = useMemo(() => {
    if (!scriptUrl || !containerId) return '';
    let parsed;
    try {
      parsed = new URL(scriptUrl);
      if (parsed.protocol !== 'https:') return '';
    } catch {
      return '';
    }
    return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta name="referrer" content="strict-origin-when-cross-origin">' +
      '<style>html,body{margin:0;padding:0;width:100%;min-height:100%;background:transparent;overflow:hidden}body{display:flex;align-items:flex-start;justify-content:center}#' +
      escapeAttribute(containerId) + '{width:100%;min-height:' + frameHeight + 'px}</style></head><body>' +
      '<div id="' + escapeAttribute(containerId) + '" data-reelbox-adsterra-zone="' +
      escapeAttribute(containerId.replace(/^container-/, '')) + '" data-reelbox-adsterra-script="' +
      escapeAttribute(parsed.href) + '" data-reelbox-adsterra-slot="' + escapeAttribute(slotId) + '"></div>' +
      '<script src="' + window.location.origin + '/adsterra-native-frame.js" defer></script></body></html>';
  }, [containerId, frameHeight, scriptUrl, slotId]);

  useEffect(() => {
    const onMessage = event => {
      if (event.source !== frameRef.current?.contentWindow || event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || data.slotId !== slotId || !String(data.type || '').startsWith('reelbox-adsterra-')) return;
      if (data.type === 'reelbox-adsterra-script-error') {
        setEmpty(true);
        if (debug()) console.warn('[ReelBox ads] native banner blocked/empty', { slot: slotId, status: data.status || 'network/CSP' });
      } else if (data.type === 'reelbox-adsterra-script-load' && debug()) {
        console.info('[ReelBox ads] native banner script loaded; impression beacon is provider-controlled', { slot: slotId, zone: data.zoneId });
      }
    };
    window.addEventListener('message', onMessage);
    if (srcDoc && debug()) {
      console.info('[ReelBox ads] native banner zone mounted', {
        slot: slotId,
        zone: containerId.replace(/^container-/, ''),
      });
    }
    if (!srcDoc) {
      setEmpty(true);
      if (debug()) console.warn('[ReelBox ads] native banner skipped: missing or invalid Adsterra config', { slot: slotId });
    }
    return () => window.removeEventListener('message', onMessage);
  }, [slotId, srcDoc]);

  if (empty) return null;
  return <aside id={slotId} className={['ad-banner', className].filter(Boolean).join(' ')} aria-label="Advertisement">
    <span className="ad-banner-label">ADVERTISEMENT</span>
    <div className="ad-banner-slot">
      <iframe
        ref={frameRef}
        title="Advertisement"
        srcDoc={srcDoc}
        loading="lazy"
        referrerPolicy="strict-origin-when-cross-origin"
        style={{ width: '100%', height: frameHeight + 'px', minHeight: frameHeight + 'px', border: 0, display: 'block' }}
      />
    </div>
  </aside>;
}
