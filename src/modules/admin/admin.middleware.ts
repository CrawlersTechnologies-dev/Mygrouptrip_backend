import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { ADMIN_PERMISSIONS, hasFullAdminAccess, isAdminUser, isSuperAdmin, type AdminPermission } from '../../utils/roles.js';

export function requireAdminUser(request: FastifyRequest) {
  const user = requireUser(request);
  if (!isAdminUser(user)) {
    throw httpError(403, 'Administrative access required');
  }
  return user;
}

export function requireSuperAdmin(request: FastifyRequest) {
  const user = requireAdminUser(request);
  if (!isSuperAdmin(user.role, user.admin_role, user.admin_role_id)) {
    throw httpError(403, 'Only a Super Admin can manage the admin team.');
  }
  return user;
}

// Longest matching prefix wins. Admin routes missing from this table are closed to custom roles.
const SECTION_BY_PREFIX: Array<[string, AdminPermission]> = [
  ['/dashboard', ADMIN_PERMISSIONS.DASHBOARD],
  ['/admin/analytics', ADMIN_PERMISSIONS.ANALYTICS],
  ['/users', ADMIN_PERMISSIONS.USERS],
  ['/deletion-requests', ADMIN_PERMISSIONS.DELETIONS],
  ['/trips', ADMIN_PERMISSIONS.TRIPS],
  ['/tour-bookings', ADMIN_PERMISSIONS.BOOKINGS],
  ['/events', ADMIN_PERMISSIONS.EVENTS],
  ['/agencies', ADMIN_PERMISSIONS.AGENCIES],
  ['/hosts', ADMIN_PERMISSIONS.HOSTS],
  ['/bookings', ADMIN_PERMISSIONS.FINANCE],
  ['/finance', ADMIN_PERMISSIONS.FINANCE],
  ['/audit-logs', ADMIN_PERMISSIONS.AUDIT_LOGS],
  ['/storage', ADMIN_PERMISSIONS.STORAGE],
  ['/settings', ADMIN_PERMISSIONS.SETTINGS],
];

/** Section an admin route belongs to, from its route pattern relative to /api. */
export function adminSectionForRoute(routeUrl: string): AdminPermission | null {
  const path = routeUrl.replace(/^\/api/, '').replace(/^\/admin(?=\/(?!analytics))/, '');
  let best: [string, AdminPermission] | null = null;
  for (const entry of SECTION_BY_PREFIX) {
    const [prefix] = entry;
    if ((path === prefix || path.startsWith(`${prefix}/`)) && (!best || prefix.length > best[0].length)) best = entry;
  }
  return best ? best[1] : null;
}

/** Blocks custom-role admins from Control Center sections their role does not include. */
export function assertAdminSectionAccess(request: FastifyRequest): void {
  const user = requireAdminUser(request);
  if (hasFullAdminAccess(user)) return;
  const section = adminSectionForRoute(request.routeOptions?.url || '');
  if (!section || !user.admin_permissions?.includes(section)) {
    throw httpError(403, "Your admin role doesn't include this section. Ask a Super Admin for access.");
  }
}

const PARTNER_PARAM_KEYS = ['agencyId', 'hostId'] as const;
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Admins who are also partners cannot approve, reject or change their own agency or host profile. */
export function assertNotOwnPartnerAction(request: FastifyRequest): void {
  if (READ_METHODS.has(request.method.toUpperCase())) return;
  const params = (request.params || {}) as Record<string, unknown>;
  const targets = PARTNER_PARAM_KEYS.map(key => params[key]).filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (targets.length === 0) return;
  const user = requireUser(request) as unknown as {
    user_id: string;
    host_profile?: { host_id?: string } | null;
    business_memberships?: Array<{ host?: { host_id?: string } | null }>;
  };
  const own = new Set<string>([user.user_id]);
  if (user.host_profile?.host_id) own.add(user.host_profile.host_id);
  for (const m of user.business_memberships || []) if (m.host?.host_id) own.add(m.host.host_id);
  if (targets.some(t => own.has(t))) {
    throw httpError(403, "You can't review or change your own agency or host profile. Ask another admin to do it.");
  }
}

export async function adminSectionGuard(request: FastifyRequest): Promise<void> {
  assertAdminSectionAccess(request);
  assertNotOwnPartnerAction(request);
}
