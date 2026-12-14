import { neon } from '@neondatabase/serverless';

const HEALTH_CACHE_CONTROL = 'public, max-age=0, s-maxage=30, stale-while-revalidate=60';
const HEALTH_CHECK_TIMEOUT_MS = 2500;

export function createHealthHandler({ neonClient = neon, fetchImpl = fetch, env = process.env } = {}) {
  return async function healthHandler(req, res) {
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); res.status(405).end(); return; }

    const checks = { database: false, redis: false };
    try {
      if (env.DATABASE_URL) {
        const sql = neonClient(env.DATABASE_URL, {
          fetchOptions: { signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS) },
        });
        await sql`SELECT 1 AS ok`;
        checks.database = true;
      }
    } catch (error) { console.error('health-database', error.message); }

    try {
      const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
      const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
      if (url && token) {
        const response = await fetchImpl(url.replace(/\/+$/, ''), {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(['PING']),
          signal: AbortSignal.timeout(2500),
        });
        checks.redis = response.ok && (await response.json()).result === 'PONG';
      }
    } catch (error) { console.error('health-redis', error.message); }

    const ok = checks.database;
    const degraded = ok && !checks.redis;
    res.statusCode = ok ? 200 : 503;
    res.setHeader('Content-Type', 'application/json');
    // Only cache a fully healthy response at the shared edge. Failures stay immediately visible.
    res.setHeader('Cache-Control', ok && !degraded ? HEALTH_CACHE_CONTROL : 'no-store');
    res.end(JSON.stringify({ ok, degraded, service: 'archive-movie-browser-api', checks }));
  };
}

export default createHealthHandler();
