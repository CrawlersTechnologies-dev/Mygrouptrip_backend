import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import {
  ACCOUNT_STATUSES,
  ACTIVE_MEMBER_STATUSES,
  ADMIN_ROLES,
  USER_ROLES,
  isAdminPermission,
  isAdminRole,
  isBlockedAccountStatus,
  isHostRole,
  isRole,
  normalizeRole,
  resolveAdminRole,
  type AdminPermission,
  type AdminRole,
} from '../../utils/roles.js';

type Tx = Prisma.TransactionClient;

export interface TeamActor {
  user_id: string;
  name?: string | null;
}

export interface RoleAssignment {
  adminRole: AdminRole;
  roleId?: string | null;
}

export interface RoleDefinitionInput {
  name: string;
  description?: string;
  permissions: AdminPermission[];
}

const MEMBER_SELECT = {
  user_id: true,
  name: true,
  email: true,
  phone: true,
  picture: true,
  role: true,
  admin_role: true,
  admin_role_id: true,
  admin_role_definition: { select: { role_id: true, name: true } },
  account_status: true,
  created_at: true,
  last_login_at: true,
  host_profile: { select: { host_id: true } },
  business_memberships: { select: { status: true } },
} as const;

type MemberRow = Prisma.UserGetPayload<{ select: typeof MEMBER_SELECT }>;

/** Admin accounts, plus partner accounts that were given a team role. */
const ADMIN_WHERE: Prisma.UserWhereInput = {
  OR: [
    { role: { equals: USER_ROLES.ADMIN, mode: 'insensitive' } },
    { admin_role: { not: null } },
  ],
};

/** Agency or host owners and active agency team members. Their `users.role` is never overwritten here. */
function isPartnerAccount(u: Pick<MemberRow, 'role' | 'host_profile' | 'business_memberships'>): boolean {
  return isHostRole(u.role) || Boolean(u.host_profile)
    || (u.business_memberships || []).some(m => ACTIVE_MEMBER_STATUSES.has(normalizeRole(m.status)));
}

const BUILT_IN_LABELS: Record<string, string> = {
  [ADMIN_ROLES.SUPER_ADMIN]: 'Super Admin',
  [ADMIN_ROLES.ADMIN]: 'Admin',
};

function memberRole(u: MemberRow): AdminRole | null {
  return resolveAdminRole(u.role, u.admin_role, u.admin_role_id);
}

function roleLabel(role: AdminRole | null, customName?: string | null): string {
  if (!role) return 'No admin access';
  return role === ADMIN_ROLES.CUSTOM ? `custom role "${customName || 'unknown'}"` : BUILT_IN_LABELS[role];
}

function toMember(u: MemberRow) {
  return {
    user_id: u.user_id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    picture: u.picture,
    admin_role: memberRole(u),
    role_id: u.admin_role_id,
    role_name: u.admin_role_definition?.name ?? null,
    account_status: u.account_status,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
    is_partner: isPartnerAccount(u),
  };
}

/** Why an account cannot be given admin access, or null when it can. */
function ineligibleReason(u: MemberRow): string | null {
  if (!isRole(u.account_status, ACCOUNT_STATUSES.ACTIVE) || isBlockedAccountStatus(u.account_status)) {
    return 'Only active accounts can be given admin access.';
  }
  return null;
}

/**
 * Partner onboarding marks the account as a host. Admin accounts keep `users.role = ADMIN`
 * so their Control Center access is not silently dropped; partner access comes from the profile.
 */
export async function markPartnerAccount(userId: string): Promise<void> {
  await prisma.user.updateMany({
    where: { user_id: userId, NOT: { role: { equals: USER_ROLES.ADMIN, mode: 'insensitive' } } },
    data: { role: USER_ROLES.HOST },
  });
}

/** Serialises team changes so two Super Admins cannot demote each other at the same time. */
async function lockAdminRows(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT user_id FROM users WHERE UPPER(TRIM(role)) = ${USER_ROLES.ADMIN} OR admin_role IS NOT NULL FOR UPDATE`;
}

async function assertAnotherSuperAdmin(tx: Tx, excludingUserId: string): Promise<void> {
  const others = await tx.user.findMany({
    where: { ...ADMIN_WHERE, NOT: { user_id: excludingUserId } },
    select: { role: true, admin_role: true, admin_role_id: true },
  });
  if (!others.some(u => resolveAdminRole(u.role, u.admin_role, u.admin_role_id) === ADMIN_ROLES.SUPER_ADMIN)) {
    throw httpError(409, 'The platform needs at least one Super Admin. Make someone else a Super Admin first.');
  }
}

function describe(u: { name: string; email: string | null; phone: string | null }): string {
  return `${u.name} (${u.email || u.phone || 'no contact'})`;
}

export async function listAdminTeam() {
  const rows = await prisma.user.findMany({ where: ADMIN_WHERE, select: MEMBER_SELECT, orderBy: { created_at: 'asc' } });
  return rows.map(toMember);
}

export async function searchAdminCandidates(query: string) {
  const q = query.trim();
  if (q.length < 3) return [];
  const digits = q.replace(/\D/g, '');
  const or: Prisma.UserWhereInput[] = [
    { email: { contains: q, mode: 'insensitive' } },
    { name: { contains: q, mode: 'insensitive' } },
  ];
  if (digits.length >= 4) or.push({ phone: { contains: digits } });

  const rows = await prisma.user.findMany({
    where: { OR: or, NOT: ADMIN_WHERE },
    select: MEMBER_SELECT,
    orderBy: { created_at: 'desc' },
    take: 10,
  });
  return rows.map(u => {
    const reason = ineligibleReason(u);
    return {
      user_id: u.user_id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      picture: u.picture,
      is_partner: isPartnerAccount(u),
      eligible: !reason,
      reason,
    };
  });
}

export async function setAdminRole(actor: TeamActor, targetId: string, assignment: RoleAssignment, ip = '') {
  const nextRole = assignment.adminRole;
  const nextRoleId = nextRole === ADMIN_ROLES.CUSTOM ? assignment.roleId || null : null;
  if (actor.user_id === targetId) {
    throw httpError(400, "You can't change your own admin role. Ask another Super Admin to do it.");
  }
  if (nextRole === ADMIN_ROLES.CUSTOM && !nextRoleId) {
    throw httpError(400, 'Choose which custom role to give this person.');
  }
  return prisma.$transaction(async tx => {
    await lockAdminRows(tx);
    const target = await tx.user.findUnique({ where: { user_id: targetId }, select: MEMBER_SELECT });
    if (!target) throw httpError(404, 'User not found. They need to sign up before you can add them.');

    const customRole = nextRoleId
      ? await tx.adminRoleDefinition.findUnique({ where: { role_id: nextRoleId }, select: { role_id: true, name: true } })
      : null;
    if (nextRoleId && !customRole) throw httpError(404, 'That custom role no longer exists. Refresh and try again.');

    const current = memberRole(target);
    if (!current) {
      const reason = ineligibleReason(target);
      if (reason) throw httpError(409, reason);
    }
    if (current === nextRole && (target.admin_role_id || null) === nextRoleId) return toMember(target);
    if (current === ADMIN_ROLES.SUPER_ADMIN) await assertAnotherSuperAdmin(tx, targetId);

    const updated = await tx.user.update({
      where: { user_id: targetId },
      data: {
        ...(isPartnerAccount(target) ? {} : { role: USER_ROLES.ADMIN }),
        admin_role: nextRole,
        admin_role_id: nextRoleId,
      },
      select: MEMBER_SELECT,
    });
    await tx.userRole.upsert({
      where: { user_id_role: { user_id: targetId, role: USER_ROLES.ADMIN } },
      create: { user_id: targetId, role: USER_ROLES.ADMIN },
      update: {},
    });
    await tx.adminAuditLog.create({
      data: {
        admin_id: actor.user_id,
        admin_name: actor.name || undefined,
        action: current ? 'CHANGE_ADMIN_ROLE' : 'GRANT_ADMIN_ACCESS',
        target_type: 'USER',
        target_id: targetId,
        details: `${describe(target)}: ${roleLabel(current, target.admin_role_definition?.name)} → ${roleLabel(nextRole, customRole?.name)}`,
        ip_address: ip,
      },
    });
    return toMember(updated);
  });
}

export async function removeAdminAccess(actor: TeamActor, targetId: string, ip = '') {
  if (actor.user_id === targetId) {
    throw httpError(400, "You can't remove your own admin access. Ask another Super Admin to do it.");
  }
  return prisma.$transaction(async tx => {
    await lockAdminRows(tx);
    const target = await tx.user.findUnique({ where: { user_id: targetId }, select: MEMBER_SELECT });
    const current = target ? memberRole(target) : null;
    if (!target || !current) throw httpError(404, 'This user is not on the admin team.');
    if (current === ADMIN_ROLES.SUPER_ADMIN) await assertAnotherSuperAdmin(tx, targetId);

    await tx.user.update({
      where: { user_id: targetId },
      data: {
        ...(isAdminRole(target.role) ? { role: isPartnerAccount(target) ? USER_ROLES.HOST : USER_ROLES.USER } : {}),
        admin_role: null,
        admin_role_id: null,
      },
    });
    await tx.userRole.deleteMany({ where: { user_id: targetId, role: USER_ROLES.ADMIN } });
    await tx.adminAuditLog.create({
      data: {
        admin_id: actor.user_id,
        admin_name: actor.name || undefined,
        action: 'REVOKE_ADMIN_ACCESS',
        target_type: 'USER',
        target_id: targetId,
        details: `${describe(target)}: ${roleLabel(current, target.admin_role_definition?.name)} → No admin access`,
        ip_address: ip,
      },
    });
    return { ok: true, user_id: targetId };
  });
}

// -----------------------------------------------------------------------------
// Custom role definitions
// -----------------------------------------------------------------------------

function cleanDefinition(input: RoleDefinitionInput) {
  const name = input.name.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 40) throw httpError(400, 'Role name must be 2 to 40 characters.');
  if (Object.values(BUILT_IN_LABELS).some(label => label.toLowerCase() === name.toLowerCase())) {
    throw httpError(409, `"${name}" is a built-in role. Choose a different name.`);
  }
  const permissions = [...new Set(input.permissions)].filter(isAdminPermission);
  if (permissions.length === 0) throw httpError(400, 'Choose at least one section this role can access.');
  return { name, description: (input.description || '').trim().slice(0, 200), permissions };
}

async function assertUniqueName(tx: Tx, name: string, exceptRoleId?: string) {
  const clash = await tx.adminRoleDefinition.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptRoleId ? { NOT: { role_id: exceptRoleId } } : {}) },
    select: { role_id: true },
  });
  if (clash) throw httpError(409, `A role called "${name}" already exists.`);
}

export async function listRoleDefinitions() {
  const rows = await prisma.adminRoleDefinition.findMany({
    orderBy: { created_at: 'asc' },
    include: { _count: { select: { members: true } } },
  });
  return rows.map(({ _count, ...role }) => ({ ...role, permissions: role.permissions.filter(isAdminPermission), member_count: _count.members }));
}

export async function createRoleDefinition(actor: TeamActor, input: RoleDefinitionInput, ip = '') {
  const data = cleanDefinition(input);
  return prisma.$transaction(async tx => {
    await assertUniqueName(tx, data.name);
    const role = await tx.adminRoleDefinition.create({ data: { ...data, created_by: actor.user_id } });
    await tx.adminAuditLog.create({
      data: {
        admin_id: actor.user_id,
        admin_name: actor.name || undefined,
        action: 'CREATE_ADMIN_ROLE',
        target_type: 'ADMIN_ROLE',
        target_id: role.role_id,
        details: `Created "${role.name}" with access to ${role.permissions.join(', ')}`,
        ip_address: ip,
      },
    });
    return { ...role, member_count: 0 };
  });
}

export async function updateRoleDefinition(actor: TeamActor, roleId: string, input: RoleDefinitionInput, ip = '') {
  const data = cleanDefinition(input);
  return prisma.$transaction(async tx => {
    const existing = await tx.adminRoleDefinition.findUnique({ where: { role_id: roleId } });
    if (!existing) throw httpError(404, 'That role no longer exists. Refresh and try again.');
    await assertUniqueName(tx, data.name, roleId);
    const role = await tx.adminRoleDefinition.update({
      where: { role_id: roleId },
      data,
      include: { _count: { select: { members: true } } },
    });
    await tx.adminAuditLog.create({
      data: {
        admin_id: actor.user_id,
        admin_name: actor.name || undefined,
        action: 'UPDATE_ADMIN_ROLE',
        target_type: 'ADMIN_ROLE',
        target_id: roleId,
        details: `"${existing.name}" (${existing.permissions.join(', ')}) → "${role.name}" (${role.permissions.join(', ')})`,
        ip_address: ip,
      },
    });
    const { _count, ...rest } = role;
    return { ...rest, member_count: _count.members };
  });
}

export async function deleteRoleDefinition(actor: TeamActor, roleId: string, ip = '') {
  return prisma.$transaction(async tx => {
    const role = await tx.adminRoleDefinition.findUnique({
      where: { role_id: roleId },
      include: { _count: { select: { members: true } } },
    });
    if (!role) throw httpError(404, 'That role no longer exists. Refresh and try again.');
    if (role._count.members > 0) {
      throw httpError(409, `"${role.name}" is still given to ${role._count.members} ${role._count.members === 1 ? 'person' : 'people'}. Change their role first.`);
    }
    await tx.adminRoleDefinition.delete({ where: { role_id: roleId } });
    await tx.adminAuditLog.create({
      data: {
        admin_id: actor.user_id,
        admin_name: actor.name || undefined,
        action: 'DELETE_ADMIN_ROLE',
        target_type: 'ADMIN_ROLE',
        target_id: roleId,
        details: `Deleted "${role.name}"`,
        ip_address: ip,
      },
    });
    return { ok: true, role_id: roleId };
  });
}
