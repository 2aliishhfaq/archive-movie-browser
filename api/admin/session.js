import { safeEqual, enforceAdminRateLimit } from '../movies.js';
import {
  createAdminSession, verifyAdminSession, readAdminSessionCookie,
  adminSessionSetCookie, adminSessionClearCookie,
} from './session-auth.js';

function respond(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.end(JSON.stringify(body));
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site' || !origin || !host) return false;
  try { return new URL(origin).host === host && new URL(origin).protocol === 'https:'; }
  catch { return false; }
}

async function bodyOf(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 4096) throw new Error('Request body too large');
  }
  return JSON.parse(raw || '{}');
}

export default async function handler(req, res) {
  const method = req.method || 'GET';
  if (!['GET', 'POST', 'DELETE'].includes(method)) {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return respond(res, 405, { error: 'Method not allowed' });
  }
  if (method !== 'GET' && !sameOrigin(req)) return respond(res, 403, { error: 'Same-origin request required.' });

  if (method === 'GET') {
    const authenticated = verifyAdminSession(readAdminSessionCookie(req.headers.cookie));
    return respond(res, 200, { authenticated });
  }

  if (method === 'DELETE') {
    return respond(res, 200, { authenticated: false }, { 'Set-Cookie': adminSessionClearCookie() });
  }

  let body;
  try { body = await bodyOf(req); }
  catch { return respond(res, 400, { error: 'Invalid login request.' }); }
  const password = typeof body.password === 'string' ? body.password : '';
  const authenticated = safeEqual(password, process.env.MOVIES_ADMIN_TOKEN);
  const limited = await enforceAdminRateLimit(req, authenticated);
  if (limited) return respond(res, limited.status, { error: limited.error }, { 'Retry-After': String(limited.retryAfter) });
  if (!authenticated) return respond(res, 401, { error: 'Incorrect password. Access denied.' });

  try {
    const session = createAdminSession();
    return respond(res, 200, { authenticated: true, expiresIn: 8 * 60 * 60 }, { 'Set-Cookie': adminSessionSetCookie(session) });
  } catch (error) {
    console.error('admin-session-create-failed', error.message);
    return respond(res, 503, { error: 'Admin session service is unavailable.' });
  }
}
