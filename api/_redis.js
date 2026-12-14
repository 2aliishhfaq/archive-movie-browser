// Upstash Redis over its REST API: one POST carries a whole pipeline. No SDK needed.
const REDIS_REQUEST_TIMEOUT_MS = 2500;

export async function redis(commands, { readOnly = false } = {}) {
  const baseUrl = process.env.KV_REST_API_URL;
  const token = readOnly
    ? process.env.KV_REST_API_READ_ONLY_TOKEN
    : process.env.KV_REST_API_TOKEN;

  if (!baseUrl || !token) {
    throw new Error(readOnly
      ? 'Redis read-only connection is not configured'
      : 'Redis connection is not configured');
  }
  if (!Array.isArray(commands)) throw new TypeError('Redis pipeline commands must be an array');

  let endpoint;
  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
      throw new Error('Invalid Redis URL');
    }
    endpoint = baseUrl;
    while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  } catch {
    throw new Error('Redis REST URL must be a valid HTTPS URL');
  }

  const response = await fetch(`${endpoint}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(REDIS_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Redis HTTP ${response.status}`);

  let entries;
  try {
    entries = await response.json();
  } catch {
    throw new Error('Redis returned invalid JSON');
  }
  if (!Array.isArray(entries) || entries.length !== commands.length ||
      entries.some(entry => !entry || typeof entry !== 'object' ||
        (!('error' in entry) && !('result' in entry)))) {
    throw new Error('Redis returned an invalid pipeline response');
  }

  const failed = entries.find(entry => entry.error);
  if (failed) throw new Error(`Redis command failed: ${failed.error}`);
  return entries.map(entry => entry.result);
}
