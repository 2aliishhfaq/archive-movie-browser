const APP_LOCK_KEY = 'reelbox:app-lock:v1';

function redisConfig() {
  return {
    url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
  };
}

async function redisPipeline(commands) {
  const { url, token } = redisConfig();
  if (!url || !token) throw new Error('App lock storage is not configured');

  let endpoint;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Invalid Redis URL');
    endpoint = url.replace(/\/+$/, '');
  } catch {
    throw new Error('App lock storage URL must be a valid HTTPS URL');
  }

  const response = await fetch(endpoint + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error('App lock storage HTTP ' + response.status);

  const entries = await response.json();
  if (!Array.isArray(entries) || entries.length !== commands.length ||
      entries.some(entry => !entry || typeof entry !== 'object' || (!('result' in entry) && !('error' in entry)))) {
    throw new Error('App lock storage returned an invalid response');
  }
  const failed = entries.find(entry => entry.error);
  if (failed) throw new Error('App lock storage command failed: ' + failed.error);
  return entries.map(entry => entry.result);
}

export async function getAppLockState() {
  const [value] = await redisPipeline([['GET', APP_LOCK_KEY]]);
  if (value === null || value === undefined) return { locked: false };
  if (value === '1' || value === 1 || value === true) return { locked: true };
  if (value === '0' || value === 0 || value === false) return { locked: false };
  throw new Error('App lock storage contains an invalid state');
}

export async function setAppLockState(locked) {
  if (typeof locked !== 'boolean') throw new TypeError('App lock state must be boolean');
  await redisPipeline([['SET', APP_LOCK_KEY, locked ? '1' : '0']]);
  return { locked };
}
