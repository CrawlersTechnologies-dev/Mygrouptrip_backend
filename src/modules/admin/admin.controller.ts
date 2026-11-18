import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { prisma } from '../../shared/database/prisma.client.js';

export function requireAdminUser(request: FastifyRequest) {
  const user = requireUser(request);
  const role = String(user.role || '').trim().toUpperCase();
  if (role !== 'ADMIN') {
    throw httpError(403, 'Administrative access required');
  }
  return user;
}
