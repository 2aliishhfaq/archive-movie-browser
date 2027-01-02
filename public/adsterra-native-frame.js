(() => {
  'use strict';
  const containerId = 'container-58e04f4bf1f5bb00db9df46d9d7008b3';
  const slots = document.querySelectorAll('#' + containerId);
  if (slots.length !== 1) {
    parent.postMessage({ type: 'reelbox-adsterra-script-error', reason: 'duplicate-container-id', count: slots.length }, location.origin);
    return;
  }
  if (window.__REELBOX_ADSTERRA_NATIVE_BANNER_STARTED__) return;
  window.__REELBOX_ADSTERRA_NATIVE_BANNER_STARTED__ = true;

  const script = document.createElement('script');
  script.async = true;
  script.fetchPriority = 'high';
  script.setAttribute('data-cfasync', 'false');
  script.src = 'https://bancadeltempoidea.org/21/58e04f4bf1f5bb00db9df46d9d7008b3';
  script.onload = () => parent.postMessage({ type: 'reelbox-adsterra-script-load' }, location.origin);
  script.onerror = () => parent.postMessage({ type: 'reelbox-adsterra-script-error', reason: 'network-csp-or-http' }, location.origin);
  slots[0].parentNode.insertBefore(script, slots[0]);
})();
