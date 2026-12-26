import crypto from 'crypto';
import { parseCookie, stringifySetCookie } from 'cookie';

export const ACCESS_COOKIE = 'collab_access';
export const REFRESH_COOKIE = 'collab_refresh';
export const ACCESS_TTL_SECONDS = 15 * 60; // 15 minutes
export const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export function parseCookies(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return {};
  try {
    return parseCookie(cookieHeader);
  } catch {
    return {};
  }
}

export function hashRefreshToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function generateRefreshToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function shouldUseSecureCookie(req) {
  if (String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true') return true;
  if (String(process.env.COOKIE_SECURE || '').toLowerCase() === 'false') return false;
  return Boolean(req?.secure || req?.headers?.['x-forwarded-proto'] === 'https');
}

export function setAuthCookies(req, res, { accessToken, refreshToken }) {
  const secure = shouldUseSecureCookie(req);
  const cookies = [
    stringifySetCookie({
      name: ACCESS_COOKIE,
      value: accessToken,
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: ACCESS_TTL_SECONDS
    }),
    stringifySetCookie({
      name: REFRESH_COOKIE,
      value: refreshToken,
      httpOnly: true,
      sameSite: 'strict',
      secure,
      path: '/api/auth',
      maxAge: REFRESH_TTL_SECONDS
    })
  ];
  res.setHeader('Set-Cookie', cookies);
}

export function clearAuthCookies(req, res) {
  const secure = shouldUseSecureCookie(req);
  const cookies = [
    stringifySetCookie({
      name: ACCESS_COOKIE,
      value: '',
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 0
    }),
    stringifySetCookie({
      name: REFRESH_COOKIE,
      value: '',
      httpOnly: true,
      sameSite: 'strict',
      secure,
      path: '/api/auth',
      maxAge: 0
    })
  ];
  res.setHeader('Set-Cookie', cookies);
}

export function extractAccessTokenFromRequest(req) {
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookies(req.headers?.cookie);
  return cookies[ACCESS_COOKIE] || null;
}

export function extractRefreshTokenFromRequest(req) {
  const cookies = parseCookies(req.headers?.cookie);
  return cookies[REFRESH_COOKIE] || null;
}
