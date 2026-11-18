import crypto from 'node:crypto';
import { env, JWT_ALGORITHM } from '../config/env.js';

/**
 * Minimal HS256 JWT (encode/decode) using the Node `crypto` module —
 * mirrors the exact `{ sub, email, exp, type: 'access' }` payload the
 * Python backend issued, so old cookies + issued tokens keep working.
 */
function b64url(input: Buffer | string): string {
  return Buffer.from(input as Buffer)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function fromB64url(s: string): Buffer {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

export interface JwtPayload {
  sub: string;
  email: string;
  exp: number;
  iat?: number;
  sid?: string;
  session_version?: number;
  type?: string;
  token_type?: 'FULL_SESSION' | 'PROFILE_SETUP';
  [key: string]: unknown;
}

export function signAccessToken(
  userId: string,
  email: string,
  tokenType: 'FULL_SESSION' | 'PROFILE_SETUP' = 'FULL_SESSION',
  sessionId?: string,
  sessionVersion = 1
): string {
  const header = { alg: JWT_ALGORITHM, typ: 'JWT' };
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresIn = tokenType === 'PROFILE_SETUP' ? 1800 : env.JWT_EXPIRES_IN_DAYS * 24 * 3600;
  const sid = sessionId || `sess_${crypto.randomBytes(16).toString('hex')}`;
  const payload: JwtPayload = {
    sub: userId,
    email,
    exp: nowSec + expiresIn,
    iat: nowSec,
    sid,
    session_version: sessionVersion,
    type: 'access',
    token_type: tokenType,
  };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', env.JWT_SECRET)
    .update(`${h}.${p}`)
    .digest();
  return `${h}.${p}.${b64url(sig)}`;
}

export function verifyAccessToken(token: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expected = crypto
    .createHmac('sha256', env.JWT_SECRET)
    .update(`${h}.${p}`)
    .digest();
  const given = fromB64url(s);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return null;
  }
  let payload: JwtPayload;
  try {
    payload = JSON.parse(fromB64url(p).toString('utf-8')) as JwtPayload;
  } catch {
    return null;
  }
  if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return payload;
}
