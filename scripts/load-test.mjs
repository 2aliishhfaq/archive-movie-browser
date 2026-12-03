const base = process.env.BASE_URL;
if (!base) throw new Error('Set BASE_URL to an isolated Vercel preview/staging URL.');
const target = new URL(process.env.LOAD_TEST_PATH || '/api/health', base);
const productionHosts = new Set(['reelboxe.vercel.app', 'www.reelboxe.vercel.app']);
if (productionHosts.has(target.hostname) || !target.hostname.endsWith('.vercel.app')) {
  throw new Error('Safety stop: load tests are allowed only on a non-production *.vercel.app preview host.');
}
const vus = Number(process.env.VUS || 100);
const durationSeconds = Number(process.env.DURATION_SECONDS || 30);
const thinkTimeMs = Number(process.env.THINK_TIME_MS || 1000);
if (![100, 500, 1000].includes(vus)) throw new Error('VUS must be 100, 500, or 1000.');
if (!Number.isInteger(durationSeconds) || durationSeconds < 5 || durationSeconds > 60) throw new Error('DURATION_SECONDS must be between 5 and 60.');
if (!Number.isInteger(thinkTimeMs) || thinkTimeMs < 250 || thinkTimeMs > 10000) throw new Error('THINK_TIME_MS must be between 250 and 10000.');
const deadline = Date.now() + durationSeconds * 1000;
const results = [];
let nextId = 0;
async function worker() {
  while (Date.now() < deadline) {
    const id = ++nextId;
    const started = performance.now();
    try {
      const response = await fetch(target, { headers: { 'x-load-test-request': String(id) }, signal: AbortSignal.timeout(10000) });
      await response.arrayBuffer();
      results.push({ status: response.status, ms: performance.now() - started });
    } catch (error) {
      results.push({ status: 0, ms: performance.now() - started, error: error.name });
    }
    // Model a human session instead of a tight request loop: one request per VU per think interval.
    await new Promise(resolve => setTimeout(resolve, thinkTimeMs));
  }
}
console.log(`Target: ${target.origin}${target.pathname}; virtual users: ${vus}; duration: ${durationSeconds}s; think time: ${thinkTimeMs}ms`);
await Promise.all(Array.from({ length: vus }, () => worker()));
const sorted = results.map(x => x.ms).sort((a, b) => a - b);
const percentile = p => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
const failures = results.filter(x => x.status < 200 || x.status >= 400).length;
const summary = {
  requests: results.length,
  failures,
  failureRate: results.length ? Number((failures / results.length * 100).toFixed(2)) : 0,
  p50Ms: Math.round(percentile(0.50)),
  p95Ms: Math.round(percentile(0.95)),
  p99Ms: Math.round(percentile(0.99)),
  statuses: Object.fromEntries([...new Set(results.map(x => x.status))].sort().map(status => [status, results.filter(x => x.status === status).length])),
};
console.log(JSON.stringify(summary, null, 2));
if (failures) process.exitCode = 1;
