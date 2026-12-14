import { timingSafeEqual } from 'node:crypto';
import { getAppLockState, setAppLockState } from './_app-lock.js';

const json = (res, status, body) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
};

function isAdmin(req) {
  const expected = process.env.MOVIES_ADMIN_TOKEN || '';
  const supplied = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length > 0 && right.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function readAction(req) {
  if (req.body && typeof req.body === 'object') return req.body.action;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body).action; } catch { return null; }
  }
  return null;
}

export default async function handler(req, res) {
  const method = req.method || 'GET';
  if (method === 'GET') {
    try {
      return json(res, 200, await getAppLockState());
    } catch (error) {
      console.error('app-lock-read-failed', error.message);
      return json(res, 503, { error: 'App access verification is temporarily unavailable.' });
    }
  }

  if (method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { error: 'Method not allowed' });
  }
  if (!isAdmin(req)) return json(res, 401, { error: 'Admin authorization required' });

  const action = readAction(req);
  if (!['lock', 'unlock'].includes(action)) return json(res, 400, { error: 'Action must be lock or unlock.' });

  try {
    const state = await setAppLockState(action === 'lock');
    return json(res, 200, state);
  } catch (error) {
    console.error('app-lock-write-failed', error.message);
    return json(res, 503, { error: 'Could not update app lock. Please retry.' });
  }
}
