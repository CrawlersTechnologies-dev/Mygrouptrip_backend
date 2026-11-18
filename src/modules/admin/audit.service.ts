import { prisma } from '../../shared/database/prisma.client.js';
import { logger } from '../../utils/logger.js';

const SYSTEM_ACTOR_ID = 'system';
const SYSTEM_ACTOR_NAME = 'SYSTEM';

export interface AuditEventInput {
  action: string;
  target_type: string;
  target_id: string;
  details?: string;
  ip_address?: string | null;
}

/**
 * Record a platform-generated (system) audit event. Unlike admin-driven audit
 * rows (which carry the acting admin's id), these rows identify the actor as
 * SYSTEM so the admin audit trail surfaces major end-user events — logins,
 * registrations, password resets — that no admin performed.
 *
 * Best-effort by design: audit persistence must never fail the operation that
 * triggered it, so errors are logged and swallowed rather than rethrown.
 */
export function recordSystemAudit(event: AuditEventInput): void {
  prisma.adminAuditLog
    .create({
      data: {
        admin_id: SYSTEM_ACTOR_ID,
        admin_name: SYSTEM_ACTOR_NAME,
        action: event.action,
        target_type: event.target_type,
        target_id: event.target_id,
        details: event.details || '',
        ip_address: event.ip_address || '',
      },
    })
    .catch((error) => {
      logger.error({ err: error, event }, 'admin audit write failed');
    });
}