import { z } from 'zod';
import { ADMIN_ROLES, ALL_ADMIN_PERMISSIONS, normalizeRole, type AdminPermission } from '../../utils/roles.js';

export const UserRoleUpdateIn = z.object({
  role: z.enum(['user', 'admin']),
});

export const AdminTeamRoleIn = z.object({
  admin_role: z.string().transform(normalizeRole).pipe(z.enum([ADMIN_ROLES.SUPER_ADMIN, ADMIN_ROLES.ADMIN, ADMIN_ROLES.CUSTOM])),
  role_id: z.string().min(1).nullish(),
});

export const AdminRoleDefinitionIn = z.object({
  name: z.string().max(80),
  description: z.string().max(400).optional(),
  permissions: z.array(z.enum(ALL_ADMIN_PERMISSIONS as [AdminPermission, ...AdminPermission[]])).max(ALL_ADMIN_PERMISSIONS.length * 2),
});

export const HostReviewIn = z.object({
  action: z.enum(['approve', 'reject', 'request_changes']),
  rejection_reason: z.string().optional(),
});

export const EventStatusUpdateIn = z.object({
  visibility: z.string().optional(),
  is_featured: z.boolean().optional(),
});

export const EventPriceUpdateIn = z.object({
  ticket_price: z.number().min(0),
  is_free: z.boolean().optional(),
});

export const RefundActionIn = z.object({
  action: z.enum(['approve', 'reject']),
});

export const SettingsUpdateIn = z.object({
  settings: z.array(
    z.object({
      key: z.string().min(1),
      value: z.string(),
      description: z.string().optional(),
    })
  ),
});
