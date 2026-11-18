import { verifyAccessToken, signAccessToken } from '../src/utils/jwt.js';
import { APPROVED_OPERATOR } from '../../partner/e2e/tokens.mjs';
import { authenticateFromToken } from '../src/middleware/auth.js';
import { isTokenRevoked } from '../src/modules/auth/session-revocation.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';

console.log('Testing token:', APPROVED_OPERATOR.token);
const payload = verifyAccessToken(APPROVED_OPERATOR.token);
console.log('Decoded payload:', payload);

const userRecord = await prisma.user.findUnique({
  where: { user_id: APPROVED_OPERATOR.userId },
  include: { host_profile: true },
});
console.log('User in DB:', userRecord ? {
  id: userRecord.user_id,
  email: userRecord.email,
  account_status: userRecord.account_status,
  role: userRecord.role,
  host: userRecord.host_profile?.status,
} : 'NOT FOUND');

const isRevoked = await isTokenRevoked(
  APPROVED_OPERATOR.token,
  payload?.sub,
  payload?.iat,
  payload?.sid,
  payload?.session_version
);
console.log('isTokenRevoked result:', isRevoked);

const authUser = await authenticateFromToken(APPROVED_OPERATOR.token);
console.log('Auth result:', authUser ? { id: authUser.user_id, role: authUser.role } : 'NULL (Failed)');

if (!authUser) {
  // Let's sign a fresh token for this user using backend's signAccessToken!
  const freshToken = signAccessToken(APPROVED_OPERATOR.userId, APPROVED_OPERATOR.email, 'FULL_SESSION');
  console.log('Fresh signed token:', freshToken);
  const freshPayload = verifyAccessToken(freshToken);
  console.log('Fresh payload:', freshPayload);
  const freshRevoked = await isTokenRevoked(
    freshToken,
    freshPayload?.sub,
    freshPayload?.iat,
    freshPayload?.sid,
    freshPayload?.session_version
  );
  console.log('fresh isTokenRevoked result:', freshRevoked);
  const freshAuth = await authenticateFromToken(freshToken);
  console.log('Fresh auth result:', freshAuth ? { id: freshAuth.user_id, role: freshAuth.role } : 'NULL (Failed)');
}

await prisma.$disconnect();

