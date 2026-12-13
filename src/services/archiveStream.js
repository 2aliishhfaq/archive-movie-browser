/**
 * Keep Archive.org media URLs direct. Native browser playback already performs
 * HTTP byte-range requests and adapts its own buffer without a Worker or MSE
 * fetch pipeline. These helpers only tune safe browser hints around that path.
 */
export function getArchiveStreamUrl(source) {
  return typeof source === 'string' ? source : '';
}

export function getArchiveDownloadUrl(source) {
  if (typeof source !== 'string' || !source.trim()) return '';
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:' && (host === 'archive.org' || host.endsWith('.archive.org'))) {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'download' && parts[1]) url.searchParams.set('download', '1');
    }
    return url.toString();
  } catch {
    return '';
  }
}

export function isArchiveDownloadUrl(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'archive.org' || host.endsWith('.archive.org')) && url.pathname.startsWith('/download/');
  } catch {
    return false;
  }
}

export function isFmp4FileName(name) {
  if (typeof name !== 'string') return false;
  const filename = name.split(/[?#]/, 1)[0];
  const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  return ['mp4', 'm4v', 'mpeg4'].includes(extension);
}

/**
 * Let the browser choose its native MP4 range/buffer strategy. Only request
 * eager preload on a confidently fast connection; constrained or unknown
 * connections fetch metadata first to avoid wasting mobile data and memory.
 */
export function getAdaptivePlaybackProfile(connection) {
  if (!connection || typeof connection !== 'object') {
    return { preload: 'metadata', network: 'unknown', eager: false };
  }

  const type = String(connection.effectiveType || '').toLowerCase();
  const saveData = connection.saveData === true;
  const downlink = Number(connection.downlink);
  const rtt = Number(connection.rtt);
  const constrained = saveData || ['slow-2g', '2g', '3g'].includes(type) ||
    (Number.isFinite(downlink) && downlink > 0 && downlink < 2) ||
    (Number.isFinite(rtt) && rtt > 600);

  if (constrained) return { preload: 'metadata', network: 'constrained', eager: false };

  const fast = type === '4g' &&
    (!Number.isFinite(downlink) || downlink >= 4) &&
    (!Number.isFinite(rtt) || rtt <= 300);

  return fast
    ? { preload: 'auto', network: 'fast', eager: true }
    : { preload: 'metadata', network: 'normal', eager: false };
}

/** Restrict speculative connection hints to Archive.org and its storage hosts. */
export function getArchivePreconnectOrigin(source) {
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== 'archive.org' && !host.endsWith('.archive.org'))) return '';
    return url.origin;
  } catch {
    return '';
  }
}
