import { createHash } from 'crypto';

/**
 * Hashes a session token before it is persisted to the `user_sessions` table so
 * a DB leak cannot be used to replay live sessions. The presented token remains
 * the client's secret; only its SHA-256 digest is stored.
 */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Wherever we match a presented token against stored `session_token` values we
 * must match both the new hashed form and legacy raw tokens already in the DB.
 */
export function sessionTokenMatchVariants(token?: string | null): string[] {
  if (!token) return [];
  const hash = hashSessionToken(token);
  return hash === token ? [hash] : [hash, token];
}