import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const ADMIN_SESSION_COOKIE = '__Host-reelbox_admin';
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;

function signature(payload, secret = process.env.MOVIES_ADMIN_TOKEN) {
  if (!secret) return '';
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function createAdminSession(secret = process.env.MOVIES_ADMIN_TOKEN, now = Date.now()) {
  if (!secret) throw new Error('Admin authentication is not configured.');
  const expires = Math.floor(now / 1000) + ADMIN_SESSION_TTL_SECONDS;
  const payload = `${expires}.${randomBytes(24).toString('base64url')}`;
  return `${payload}.${signature(payload, secret)}`;
}

export function verifyAdminSession(value, secret = process.env.MOVIES_ADMIN_TOKEN, now = Date.now()) {
  if (!secret || typeof value !== 'string' || value.length > 256) return false;
  const parts = value.split('.');
  if (parts.length !== 3 || !/^\d{10}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{20,64}$/.test(parts[1])) return false;
  const expires = Number(parts[0]);
  const current = Math.floor(now / 1000);
  if (!Number.isSafeInteger(expires) || expires <= current || expires > current + ADMIN_SESSION_TTL_SECONDS) return false;
  const expected = Buffer.from(signature(`${parts[0]}.${parts[1]}`, secret));
  const supplied = Buffer.from(parts[2]);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function adminSessionSetCookie(value) {
  return `${ADMIN_SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SECONDS}`;
}

export function adminSessionClearCookie() {
  return `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function readAdminSessionCookie(header = '') {
  const item = String(header).split(';').map(part => part.trim()).find(part => part.startsWith(`${ADMIN_SESSION_COOKIE}=`));
  return item ? item.slice(ADMIN_SESSION_COOKIE.length + 1) : '';
}
