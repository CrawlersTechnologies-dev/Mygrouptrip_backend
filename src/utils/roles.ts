/**
 * Single source of truth for role / status names.
 *
 * RULES (see AGENTS.md):
 *  - Canonical values are ALWAYS uppercase.
 *  - COMPARISONS ARE ALWAYS CASE-INSENSITIVE — use the helpers in this file.
 *  - NEVER hardcode role/status string literals in service/route code.
 *  - Reuse these constants and helpers everywhere; never re-declare literals.
 */

// -----------------------------------------------------------------------------
// User roles (free-form string on `users.role`, default stored as `user`)
// -----------------------------------------------------------------------------
export const BANK_REVIEW_STATUSES = { VERIFIED: 'VERIFIED', PENDING: 'PENDING', REJECTED: 'REJECTED' } as const;

export const USER_ROLES = {
  USER: 'USER',
  HOST: 'HOST',
  ADMIN: 'ADMIN',
  TOUR_OPERATOR: 'TOUR_OPERATOR',
} as const;
export type UserRole = (typeof USER_ROLES)[keyof typeof USER_ROLES];

// -----------------------------------------------------------------------------
// Admin team roles (`users.admin_role`; see resolveAdminRole for partner accounts)
// -----------------------------------------------------------------------------
export const ADMIN_ROLES = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN: 'ADMIN',
  CUSTOM: 'CUSTOM',
} as const;
export type AdminRole = (typeof ADMIN_ROLES)[keyof typeof ADMIN_ROLES];

/** Control Center sections a custom admin role can be granted. */
export const ADMIN_PERMISSIONS = {
  DASHBOARD: 'DASHBOARD',
  ANALYTICS: 'ANALYTICS',
  USERS: 'USERS',
  TRIPS: 'TRIPS',
  BOOKINGS: 'BOOKINGS',
  AGENCIES: 'AGENCIES',
  HOSTS: 'HOSTS',
  EVENTS: 'EVENTS',
  FINANCE: 'FINANCE',
  AUDIT_LOGS: 'AUDIT_LOGS',
  DELETIONS: 'DELETIONS',
  STORAGE: 'STORAGE',
  SETTINGS: 'SETTINGS',
} as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[keyof typeof ADMIN_PERMISSIONS];
export const ALL_ADMIN_PERMISSIONS: readonly AdminPermission[] = Object.values(ADMIN_PERMISSIONS);

// -----------------------------------------------------------------------------
// Account lifecycle statuses (`users.account_status` + runtime extensions)
// -----------------------------------------------------------------------------
export const ACCOUNT_STATUSES = {
  ACTIVE: 'ACTIVE',
  PENDING_DELETION: 'PENDING_DELETION',
  DELETED: 'DELETED',
  SUSPENDED: 'SUSPENDED',
  BANNED: 'BANNED',
  DEACTIVATED: 'DEACTIVATED',
} as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[keyof typeof ACCOUNT_STATUSES];

// Statuses that completely block an account from any authenticated access.
export const BLOCKED_ACCOUNT_STATUSES: ReadonlySet<string> = new Set([
  ACCOUNT_STATUSES.SUSPENDED,
  ACCOUNT_STATUSES.BANNED,
]);

// -----------------------------------------------------------------------------
// Departure statuses (`departures.status`)
// -----------------------------------------------------------------------------
export const DEPARTURE_STATUSES = {
  OPEN: 'OPEN',
  GUARANTEED: 'GUARANTEED',
  SOLD_OUT: 'SOLD_OUT',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
} as const;
export type DepartureStatus = (typeof DEPARTURE_STATUSES)[keyof typeof DEPARTURE_STATUSES];

export const VALID_DEPARTURE_STATUSES: ReadonlySet<string> = new Set(
  Object.values(DEPARTURE_STATUSES)
);

export function isValidDepartureStatus(value: unknown): value is DepartureStatus {
  return typeof value === 'string' && VALID_DEPARTURE_STATUSES.has(value.trim().toUpperCase());
}

// -----------------------------------------------------------------------------
// Host profile statuses (`host_profile.status`)
// -----------------------------------------------------------------------------
export const HOST_STATUSES = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  UNDER_REVIEW: 'UNDER_REVIEW',
  NEEDS_CHANGES: 'NEEDS_CHANGES',
  APPROVED: 'APPROVED',
  SUSPENDED: 'SUSPENDED',
  BLOCKED: 'BLOCKED',
  REJECTED: 'REJECTED',
  VERIFIED: 'VERIFIED', // legacy status — still treated as fully operable
} as const;
export type HostStatus = (typeof HOST_STATUSES)[keyof typeof HOST_STATUSES];

// Host statuses allowed to operate (create tours, book, publish, transact).
export const OPERABLE_HOST_STATUSES: ReadonlySet<string> = new Set([
  HOST_STATUSES.APPROVED,
  HOST_STATUSES.VERIFIED,
]);

// Host statuses locked out of operating entirely.
export const LOCKED_HOST_STATUSES: ReadonlySet<string> = new Set([
  HOST_STATUSES.SUSPENDED,
  HOST_STATUSES.BLOCKED,
  HOST_STATUSES.REJECTED,
]);

// -----------------------------------------------------------------------------
// Business team roles (`business_team_members.role`)
// -----------------------------------------------------------------------------
export const BUSINESS_ROLES: readonly string[] = [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'STAFF',
  'FINANCE',
] as const;
export type BusinessRole = (typeof BUSINESS_ROLES)[number];

// -----------------------------------------------------------------------------
// Business / trip team membership statuses
// -----------------------------------------------------------------------------
export const MEMBER_STATUSES: readonly string[] = [
  'ACTIVE',
  'INVITED',
  'SUSPENDED',
] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export const ACTIVE_MEMBER_STATUSES: ReadonlySet<string> = new Set(['ACTIVE']);

// -----------------------------------------------------------------------------
// Helpers — ALWAYS case-insensitive
// -----------------------------------------------------------------------------

/** Trim + uppercase normalization. Never trust stored casing. */
export function normalizeRole(value: string | null | undefined): string {
  return (value ?? '').trim().toUpperCase();
}

/** Case-insensitive equality check between a stored value and a canonical constant. */
export function isRole(value: string | null | undefined, expected: string): boolean {
  return normalizeRole(value) === expected.toUpperCase();
}

export function isUserRole(value: string | null | undefined): boolean {
  return isRole(value, USER_ROLES.USER);
}

export function isHostRole(value: string | null | undefined): boolean {
  return isRole(value, USER_ROLES.HOST);
}

export function isAdminRole(value: string | null | undefined): boolean {
  return isRole(value, USER_ROLES.ADMIN);
}

export function isTourOperatorRole(value: string | null | undefined): boolean {
  return isRole(value, USER_ROLES.TOUR_OPERATOR);
}

export function isAdminPermission(value: unknown): value is AdminPermission {
  return typeof value === 'string' && (ALL_ADMIN_PERMISSIONS as readonly string[]).includes(value);
}

/**
 * Effective admin team role for a user, or null when the user is not an admin.
 * `users.role = ADMIN` is an admin; missing or unknown stored values resolve to
 * ADMIN, never SUPER_ADMIN. A partner account keeps its own `users.role` and is an
 * admin only through an explicit stored team role. A linked custom role always wins.
 */
export function resolveAdminRole(role: string | null | undefined, adminRole: unknown, adminRoleId?: unknown): AdminRole | null {
  const customRoleId = typeof adminRoleId === 'string' && adminRoleId ? adminRoleId : null;
  const stored = typeof adminRole === 'string' ? normalizeRole(adminRole) : '';
  if (!isAdminRole(role)) {
    if (stored === ADMIN_ROLES.CUSTOM) return customRoleId ? ADMIN_ROLES.CUSTOM : null;
    if (stored === ADMIN_ROLES.SUPER_ADMIN) return customRoleId ? ADMIN_ROLES.CUSTOM : ADMIN_ROLES.SUPER_ADMIN;
    if (stored === ADMIN_ROLES.ADMIN) return customRoleId ? ADMIN_ROLES.CUSTOM : ADMIN_ROLES.ADMIN;
    return null;
  }
  if (customRoleId) return ADMIN_ROLES.CUSTOM;
  return stored === ADMIN_ROLES.SUPER_ADMIN ? ADMIN_ROLES.SUPER_ADMIN : ADMIN_ROLES.ADMIN;
}

/** True when the user has any Control Center access (admin account or partner with a team role). */
export function isAdminUser(user: AdminAccessSubject | null | undefined): boolean {
  return resolveAdminRole(user?.role, user?.admin_role, user?.admin_role_id) !== null;
}

export function isSuperAdmin(role: string | null | undefined, adminRole: unknown, adminRoleId?: unknown): boolean {
  return resolveAdminRole(role, adminRole, adminRoleId) === ADMIN_ROLES.SUPER_ADMIN;
}

export interface AdminAccessSubject {
  role?: string | null;
  admin_role?: unknown;
  admin_role_id?: unknown;
}

/**
 * True for Super Admins and full Admins. Custom-role admins are limited to their
 * Control Center sections and must not inherit platform-wide ownership bypasses.
 */
export function hasFullAdminAccess(user: AdminAccessSubject | null | undefined): boolean {
  const resolved = resolveAdminRole(user?.role, user?.admin_role, user?.admin_role_id);
  return resolved === ADMIN_ROLES.SUPER_ADMIN || resolved === ADMIN_ROLES.ADMIN;
}

/** Sections a user may open; unknown stored permission keys are dropped. */
export function resolveAdminPermissions(
  user: AdminAccessSubject | null | undefined,
  customPermissions: unknown,
): AdminPermission[] {
  const resolved = resolveAdminRole(user?.role, user?.admin_role, user?.admin_role_id);
  if (!resolved) return [];
  if (resolved !== ADMIN_ROLES.CUSTOM) return [...ALL_ADMIN_PERMISSIONS];
  return Array.isArray(customPermissions) ? customPermissions.filter(isAdminPermission) : [];
}

/** True when a host profile status is one of the operable (approved/verified) statuses. */
export function isOperableHostStatus(status: string | null | undefined): boolean {
  return OPERABLE_HOST_STATUSES.has(normalizeRole(status));
}

/**
 * Prisma-style relation/field filter for operable host statuses that is
 * case-insensitive. Prisma `in` filters match exact casing while legacy rows
 * are stored lowercase (e.g. `'approved'`), so filter with `equals` +
 * `mode: 'insensitive'` per canonical status instead.
 *
 * Usage in a relation:
 *   prisma.tour.findMany({ where: { host: operableHostStatusFilter() } })
 * Usage as a top-level field:
 *   prisma.hostProfile.findFirst({ where: { ...operableHostStatusFilter() } })
 */
export function operableHostStatusFilter(): {
  OR: Array<{ status: { equals: string; mode: 'insensitive' } }>;
} {
  return {
    OR: [...OPERABLE_HOST_STATUSES].map(status => ({
      status: { equals: status, mode: 'insensitive' as const },
    })),
  };
}

/** True when a host profile status is suspended or rejected. */
export function isLockedHostStatus(status: string | null | undefined): boolean {
  return LOCKED_HOST_STATUSES.has(normalizeRole(status));
}

// Rejected agency applications may correct and resubmit; operating access still
// requires admin approval. Suspended/blocked accounts cannot reopen themselves.
export function isLockedAgencyKycStatus(status: string | null | undefined): boolean {
  return isLockedHostStatus(status) && normalizeRole(status) !== HOST_STATUSES.REJECTED;
}

/** True when an account status blocks all authenticated access (suspended/banned). */
export function isBlockedAccountStatus(status: string | null | undefined): boolean {
  return BLOCKED_ACCOUNT_STATUSES.has(normalizeRole(status));
}

export function isBusinessRole(value: unknown): value is BusinessRole {
  return typeof value === 'string' && BUSINESS_ROLES.includes(normalizeRole(value));
}

export function isMemberStatus(value: unknown): value is MemberStatus {
  return typeof value === 'string' && MEMBER_STATUSES.includes(normalizeRole(value));
}

// Financial lifecycle values. Persist legacy event/order casing only at the storage boundary.
export const BOOKING_STATUSES = {
  PENDING_PAYMENT: 'PENDING_PAYMENT', CONFIRMED: 'CONFIRMED', CHECKED_IN: 'CHECKED_IN',
  CANCELLED: 'CANCELLED', EXPIRED: 'EXPIRED', REFUNDED: 'REFUNDED',
} as const;
export const PAYMENT_STATUSES = {
  CREATED: 'CREATED', PENDING: 'PENDING', PAID: 'PAID', FAILED: 'FAILED',
  CANCELLED: 'CANCELLED', EXPIRED: 'EXPIRED', REFUNDED: 'REFUNDED', COMPLETED: 'COMPLETED',
} as const;
export const EVENT_STATUSES = { DRAFT: 'DRAFT', BOOKING_CLOSED: 'BOOKING_CLOSED' } as const;
export const SETTLEMENT_MODES = { OFF: 'OFF', PREVIEW: 'PREVIEW', AUTOMATIC: 'AUTOMATIC' } as const;
export const PAYOUT_STAGES = { BEFORE: 'STAGE_1_PRE_DEPARTURE', AFTER: 'STAGE_2_POST_DEPARTURE' } as const;
export const PAYOUT_STATES = { PENDING: 'PENDING', ELIGIBLE: 'ELIGIBLE', AWAITING_APPROVAL: 'AWAITING_APPROVAL', AWAITING_DEPARTURE: 'AWAITING_DEPARTURE', AWAITING_EVIDENCE: 'AWAITING_EVIDENCE', CLEARANCE: 'CLEARANCE', ON_HOLD: 'ON_HOLD', PROCESSING: 'PROCESSING', COMPLETED: 'COMPLETED', FAILED: 'FAILED', REVERSED: 'REVERSED', NOT_REQUIRED: 'NOT_REQUIRED' } as const;
export const EVIDENCE_STATES = { PENDING: 'PENDING', APPROVED: 'APPROVED', REJECTED: 'REJECTED' } as const;
export const SETTLEMENT_HOLD_SCOPES = { PARTNER: 'PARTNER', TRIP: 'TRIP' } as const;

export const CASHFREE_REFUND_STATES = { SUCCESS: 'SUCCESS', FAILED: 'FAILED', CANCELLED: 'CANCELLED' } as const;

// Historical successful payout states retained for ledger compatibility.
export const LEGACY_PAID_PAYOUT_STATES = ['PROCESSED', 'SETTLED'] as const;

export const TOUR_STATUSES = { DRAFT: 'DRAFT', PUBLISHED: 'PUBLISHED', ARCHIVED: 'ARCHIVED' } as const;

export const TRIP_LIFECYCLE_STATUSES = { PLANNING: 'PLANNING', ACTIVE: 'ACTIVE', COMPLETED: 'COMPLETED', CANCELLED: 'CANCELLED', ARCHIVED: 'ARCHIVED' } as const;

// Gateway and checkout states shared by canonical tour recovery and inventory reconciliation.
export const CHECKOUT_STATES = {
  NONE: 'NONE', READY: 'READY', FAILED: 'FAILED', CANCELLED: 'CANCELLED',
  PROCESSING: 'PROCESSING', VERIFICATION_UNAVAILABLE: 'VERIFICATION_UNAVAILABLE',
  CONFIRMED: 'CONFIRMED', EXPIRED: 'EXPIRED', RECONCILIATION_REQUIRED: 'RECONCILIATION_REQUIRED',
} as const;
export const GATEWAY_ORDER_STATES = { ACTIVE: 'ACTIVE', PAID: 'PAID', EXPIRED: 'EXPIRED', TERMINATED: 'TERMINATED' } as const;
export const GATEWAY_ATTEMPT_STATES = { SUCCESS: 'SUCCESS', PENDING: 'PENDING', INITIATED: 'INITIATED', NOT_ATTEMPTED: 'NOT_ATTEMPTED', FAILED: 'FAILED', USER_DROPPED: 'USER_DROPPED', CANCELLED: 'CANCELLED' } as const;
export const TRAVELER_GENDERS = ['MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY'] as const;

export const AVAILABILITY_STATES = { TEMPORARILY_HELD: 'TEMPORARILY_HELD' } as const;
