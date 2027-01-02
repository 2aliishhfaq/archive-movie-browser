(() => {
  'use strict';
  const slot = document.querySelector('[data-reelbox-adsterra-zone]');
  if (!slot) return;
  const zoneId = slot.dataset.reelboxAdsterraZone;
  const slotId = slot.dataset.reelboxAdsterraSlot;
  const scriptUrl = slot.dataset.reelboxAdsterraScript;
  if (!zoneId || !slotId || !scriptUrl) return;

  const script = document.createElement('script');
  script.async = true;
  script.setAttribute('data-cfasync', 'false');
  script.dataset.reelboxAdsterraNative = zoneId;
  script.onload = () => {
    parent.postMessage({ type: 'reelbox-adsterra-script-load', slotId, zoneId }, location.origin);
  };
  script.onerror = () => {
    parent.postMessage({ type: 'reelbox-adsterra-script-error', slotId, zoneId, status: 'network/CSP' }, location.origin);
  };
  script.src = scriptUrl;
  slot.parentNode.insertBefore(script, slot);
})();
