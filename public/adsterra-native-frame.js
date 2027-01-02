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
  const slot = slots[0];

  const reportHeight = () => {
    const height = Math.min(400, Math.max(
      90,
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
      slot.scrollHeight,
      Math.ceil(slot.getBoundingClientRect().height)
    ));
    parent.postMessage({ type: 'reelbox-adsterra-resize', height }, location.origin);
  };
  if ('ResizeObserver' in window) {
    const resizeObserver = new ResizeObserver(reportHeight);
    resizeObserver.observe(slot);
    resizeObserver.observe(document.body);
  }
  const mutationObserver = new MutationObserver(reportHeight);
  mutationObserver.observe(slot, { childList: true, subtree: true, attributes: true });
  window.addEventListener('load', reportHeight, { once: true });

  const script = document.createElement('script');
  script.async = true;
  script.fetchPriority = 'high';
  script.setAttribute('data-cfasync', 'false');
  script.src = 'https://bancadeltempoidea.org/21/58e04f4bf1f5bb00db9df46d9d7008b3';
  script.onload = () => {
    parent.postMessage({ type: 'reelbox-adsterra-script-load' }, location.origin);
    requestAnimationFrame(reportHeight);
  };
  script.onerror = () => parent.postMessage({ type: 'reelbox-adsterra-script-error', reason: 'network-csp-or-http' }, location.origin);
  slot.parentNode.insertBefore(script, slot);
  requestAnimationFrame(reportHeight);
})();
