import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import {
  adminSectionForRoute,
  assertAdminSectionAccess,
  assertNotOwnPartnerAction,
  requireSuperAdmin,
} from '../src/modules/admin/admin.middleware.js';
import {
  createRoleDefinition,
  deleteRoleDefinition,
  markPartnerAccount,
  removeAdminAccess,
  setAdminRole,
} from '../src/modules/admin/admin-team.service.js';
import {
  ADMIN_PERMISSIONS,
  ADMIN_ROLES,
  ALL_ADMIN_PERMISSIONS,
  hasFullAdminAccess,
  isAdminUser,
  isSuperAdmin,
  resolveAdminPermissions,
  resolveAdminRole,
} from '../src/utils/roles.js';

const actor = { user_id: 'usr_super', name: 'Super One' };

function user(overrides: Record<string, unknown> = {}) {
  return {
    user_id: 'usr_target',
    name: 'Target User',
    email: 'target@example.com',
    phone: null,
    picture: '',
    role: 'user',
    admin_role: null,
    admin_role_id: null,
    admin_role_definition: null,
    account_status: 'ACTIVE',
    created_at: new Date('2026-01-01'),
    last_login_at: null,
    host_profile: null,
    business_memberships: [],
    ...overrides,
  };
}

/** Runs the service against an in-memory transaction and records every write. */
function mockTransaction(
  target: Record<string, unknown> | null,
  otherAdmins: Array<Record<string, unknown>> = [],
  roles: Record<string, any> = {},
) {
  const writes: Record<string, any[]> = { update: [], upsert: [], deleteMany: [], audit: [], roleCreate: [], roleDelete: [] };
  const tx = {
    $queryRaw: async () => [],
    user: {
      findUnique: async () => target,
      findMany: async () => otherAdmins,
      update: async ({ data }: any) => { writes.update.push(data); return { ...target, ...data }; },
    },
    userRole: {
      upsert: async (args: any) => { writes.upsert.push(args); return {}; },
      deleteMany: async (args: any) => { writes.deleteMany.push(args); return { count: 1 }; },
    },
    adminRoleDefinition: {
      findUnique: async ({ where }: any) => roles[where.role_id] ?? null,
      findFirst: async ({ where }: any) => Object.values(roles).find(r => r.name.toLowerCase() === where.name.equals.toLowerCase()) ?? null,
      create: async ({ data }: any) => { writes.roleCreate.push(data); return { role_id: 'role_new', ...data }; },
      delete: async (args: any) => { writes.roleDelete.push(args); return {}; },
    },
    adminAuditLog: { create: async ({ data }: any) => { writes.audit.push(data); return data; } },
  };
  const original = prisma.$transaction;
  (prisma as any).$transaction = async (fn: (t: typeof tx) => unknown) => fn(tx);
  return { writes, restore: () => { (prisma as any).$transaction = original; } };
}

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

describe('admin role resolution', () => {
  it('resolves team roles case-insensitively and never defaults to Super Admin', () => {
    expect(resolveAdminRole('user', null)).toBeNull();
    expect(resolveAdminRole('admin', null)).toBe(ADMIN_ROLES.ADMIN);
    expect(resolveAdminRole('ADMIN', 'super_admin')).toBe(ADMIN_ROLES.SUPER_ADMIN);
    expect(resolveAdminRole('admin', 'OWNER')).toBe(ADMIN_ROLES.ADMIN);
    expect(resolveAdminRole('admin', 'SUPER_ADMIN', 'role_1')).toBe(ADMIN_ROLES.CUSTOM);
    expect(isSuperAdmin('admin', 'SUPER_ADMIN')).toBe(true);
  });

  it('treats a partner as an admin only through an explicit stored team role', () => {
    expect(resolveAdminRole('host', null)).toBeNull();
    expect(resolveAdminRole('host', 'OWNER')).toBeNull();
    expect(resolveAdminRole('host', 'CUSTOM')).toBeNull();
    expect(resolveAdminRole('host', 'CUSTOM', 'role_1')).toBe(ADMIN_ROLES.CUSTOM);
    expect(resolveAdminRole('host', 'admin')).toBe(ADMIN_ROLES.ADMIN);
    expect(resolveAdminRole('user', 'SUPER_ADMIN')).toBe(ADMIN_ROLES.SUPER_ADMIN);
    expect(isAdminUser({ role: 'host', admin_role: 'CUSTOM', admin_role_id: 'role_1' })).toBe(true);
    expect(isAdminUser({ role: 'host' })).toBe(false);
    expect(hasFullAdminAccess({ role: 'host', admin_role: 'CUSTOM', admin_role_id: 'role_1' })).toBe(false);
    expect(hasFullAdminAccess({ role: 'host' })).toBe(false);
  });

  it('stops admins from approving or changing their own agency or host profile', () => {
    const partnerAdmin = {
      user_id: 'usr_p',
      role: 'host',
      admin_role: 'CUSTOM',
      admin_role_id: 'role_1',
      host_profile: { host_id: 'host_own' },
      business_memberships: [{ host: { host_id: 'host_team' } }],
    };
    const request = (method: string, params: Record<string, string>) => ({ method, params, user: partnerAdmin }) as any;
    expect(() => assertNotOwnPartnerAction(request('POST', { agencyId: 'host_own' }))).toThrow(/your own agency/);
    expect(() => assertNotOwnPartnerAction(request('POST', { agencyId: 'usr_p' }))).toThrow(/your own agency/);
    expect(() => assertNotOwnPartnerAction(request('POST', { hostId: 'host_team' }))).toThrow(/your own agency/);
    expect(() => assertNotOwnPartnerAction(request('POST', { agencyId: 'host_other' }))).not.toThrow();
    expect(() => assertNotOwnPartnerAction(request('GET', { agencyId: 'host_own' }))).not.toThrow();
    expect(() => assertNotOwnPartnerAction(request('POST', { bookingId: 'host_own' }))).not.toThrow();
  });

  it('keeps existing admins at full access and limits custom roles to their sections', () => {
    expect(hasFullAdminAccess({ role: 'admin' })).toBe(true);
    expect(hasFullAdminAccess({ role: 'ADMIN', admin_role: 'SUPER_ADMIN' })).toBe(true);
    expect(hasFullAdminAccess({ role: 'admin', admin_role: 'CUSTOM', admin_role_id: 'role_1' })).toBe(false);
    expect(hasFullAdminAccess({ role: 'user' })).toBe(false);
    expect(resolveAdminPermissions({ role: 'admin' }, null)).toEqual([...ALL_ADMIN_PERMISSIONS]);
    expect(resolveAdminPermissions({ role: 'admin', admin_role_id: 'role_1' }, ['FINANCE', 'MADE_UP'])).toEqual(['FINANCE']);
    expect(resolveAdminPermissions({ role: 'admin', admin_role_id: 'role_1' }, undefined)).toEqual([]);
    expect(resolveAdminPermissions({ role: 'user' }, ['FINANCE'])).toEqual([]);
  });

  it('maps every admin route to its Control Center section', () => {
    expect(adminSectionForRoute('/api/admin/dashboard')).toBe(ADMIN_PERMISSIONS.DASHBOARD);
    expect(adminSectionForRoute('/api/admin/analytics/overview')).toBe(ADMIN_PERMISSIONS.ANALYTICS);
    expect(adminSectionForRoute('/api/admin/users/:userId')).toBe(ADMIN_PERMISSIONS.USERS);
    expect(adminSectionForRoute('/api/admin/deletion-requests/:deletion_id/cancel')).toBe(ADMIN_PERMISSIONS.DELETIONS);
    expect(adminSectionForRoute('/api/admin/tour-bookings/tickets/:ticketId/check-in')).toBe(ADMIN_PERMISSIONS.BOOKINGS);
    expect(adminSectionForRoute('/api/admin/bookings/:bookingId/refund')).toBe(ADMIN_PERMISSIONS.FINANCE);
    expect(adminSectionForRoute('/api/admin/finance/payout-stages/:id/approve')).toBe(ADMIN_PERMISSIONS.FINANCE);
    expect(adminSectionForRoute('/api/admin/agencies/:agencyId/bank/review')).toBe(ADMIN_PERMISSIONS.AGENCIES);
    expect(adminSectionForRoute('/api/admin/team')).toBeNull();
    expect(adminSectionForRoute('/api/admin/somewhere-new')).toBeNull();
  });

  it('lets custom roles into granted sections only and fails closed for unmapped routes', () => {
    const custom = { user_id: 'c', role: 'ADMIN', admin_role: 'CUSTOM', admin_role_id: 'role_1', admin_permissions: ['FINANCE'] };
    const request = (url: string, u: Record<string, unknown> = custom) => ({ user: u, routeOptions: { url } }) as any;
    expect(() => assertAdminSectionAccess(request('/api/admin/finance/settlements'))).not.toThrow();
    expect(() => assertAdminSectionAccess(request('/api/admin/users'))).toThrow(/doesn't include this section/);
    expect(() => assertAdminSectionAccess(request('/api/admin/somewhere-new'))).toThrow(/doesn't include this section/);
    const full = { user_id: 'a', role: 'ADMIN', admin_role: 'ADMIN' };
    expect(() => assertAdminSectionAccess(request('/api/admin/somewhere-new', full))).not.toThrow();
    expect(() => assertAdminSectionAccess(request('/api/admin/users', { user_id: 'u', role: 'USER' }))).toThrow(/Administrative access/);
  });

  it('only lets Super Admins manage the team', () => {
    expect(() => requireSuperAdmin({ user: { user_id: 'a', role: 'ADMIN', admin_role: 'ADMIN' } } as any)).toThrow(/Super Admin/);
    expect(() => requireSuperAdmin({ user: { user_id: 'c', role: 'ADMIN', admin_role: 'SUPER_ADMIN', admin_role_id: 'role_1' } } as any)).toThrow(/Super Admin/);
    expect(() => requireSuperAdmin({ user: { user_id: 'u', role: 'USER' } } as any)).toThrow(/Administrative access/);
    expect(requireSuperAdmin({ user: { user_id: 's', role: 'ADMIN', admin_role: 'SUPER_ADMIN' } } as any).user_id).toBe('s');
  });
});

describe('admin team changes', () => {
  it('grants admin access to an eligible user with an audited, role-synced write', async () => {
    const m = mockTransaction(user());
    restore = m.restore;
    const member = await setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.ADMIN }, '10.0.0.1');
    expect(member.admin_role).toBe(ADMIN_ROLES.ADMIN);
    expect(m.writes.update[0]).toEqual({ role: 'ADMIN', admin_role: 'ADMIN', admin_role_id: null });
    expect(m.writes.upsert[0].create).toEqual({ user_id: 'usr_target', role: 'ADMIN' });
    expect(m.writes.audit[0]).toMatchObject({ admin_id: 'usr_super', action: 'GRANT_ADMIN_ACCESS', target_id: 'usr_target', ip_address: '10.0.0.1' });
    expect(m.writes.audit[0].details).toContain('No admin access → Admin');
  });

  it('assigns a custom role only when it exists', async () => {
    let m = mockTransaction(user(), [], { role_fin: { role_id: 'role_fin', name: 'Finance' } });
    await setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.CUSTOM, roleId: 'role_fin' });
    expect(m.writes.update[0]).toEqual({ role: 'ADMIN', admin_role: 'CUSTOM', admin_role_id: 'role_fin' });
    expect(m.writes.audit[0].details).toContain('custom role "Finance"');
    m.restore();

    m = mockTransaction(user());
    restore = m.restore;
    await expect(setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.CUSTOM, roleId: 'gone' })).rejects.toMatchObject({ statusCode: 404 });
    await expect(setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.CUSTOM })).rejects.toMatchObject({ statusCode: 400 });
    expect(m.writes.update).toHaveLength(0);
  });

  it('refuses self-changes and inactive accounts', async () => {
    await expect(setAdminRole(actor, 'usr_super', { adminRole: ADMIN_ROLES.ADMIN })).rejects.toMatchObject({ statusCode: 400 });
    await expect(removeAdminAccess(actor, 'usr_super')).rejects.toMatchObject({ statusCode: 400 });

    const m = mockTransaction(user({ account_status: 'PENDING_DELETION' }));
    restore = m.restore;
    await expect(setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.ADMIN })).rejects.toMatchObject({ statusCode: 409 });
    expect(m.writes.update).toHaveLength(0);
  });

  it('gives partners an admin role without touching their partner role', async () => {
    for (const target of [
      user({ role: 'host', host_profile: { host_id: 'h1' } }),
      user({ business_memberships: [{ status: 'active' }] }),
    ]) {
      const m = mockTransaction(target, [], { role_kyc: { role_id: 'role_kyc', name: 'Agency KYC' } });
      const member = await setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.CUSTOM, roleId: 'role_kyc' });
      expect(m.writes.update[0]).toEqual({ admin_role: 'CUSTOM', admin_role_id: 'role_kyc' });
      expect(member.is_partner).toBe(true);
      m.restore();
    }

    const m = mockTransaction(user({ role: 'host', admin_role: 'CUSTOM', admin_role_id: 'role_kyc', host_profile: { host_id: 'h1' } }));
    restore = m.restore;
    await removeAdminAccess(actor, 'usr_target');
    expect(m.writes.update[0]).toEqual({ admin_role: null, admin_role_id: null });
  });

  it('returns an admin who is also a partner to the host role when access is removed', async () => {
    const m = mockTransaction(user({ role: 'ADMIN', admin_role: 'ADMIN', host_profile: { host_id: 'h1' } }));
    restore = m.restore;
    await removeAdminAccess(actor, 'usr_target');
    expect(m.writes.update[0]).toEqual({ role: 'HOST', admin_role: null, admin_role_id: null });
  });

  it('keeps at least one Super Admin when demoting or removing', async () => {
    const lastSuper = user({ role: 'admin', admin_role: 'SUPER_ADMIN' });
    let m = mockTransaction(lastSuper, [{ role: 'admin', admin_role: 'ADMIN', admin_role_id: null }]);
    await expect(setAdminRole(actor, 'usr_target', { adminRole: ADMIN_ROLES.ADMIN })).rejects.toMatchObject({ statusCode: 409 });
    await expect(removeAdminAccess(actor, 'usr_target')).rejects.toMatchObject({ statusCode: 409 });
    expect(m.writes.update).toHaveLength(0);
    m.restore();

    m = mockTransaction(lastSuper, [{ role: 'admin', admin_role: 'SUPER_ADMIN', admin_role_id: null }]);
    restore = m.restore;
    await removeAdminAccess(actor, 'usr_target');
    expect(m.writes.update[0]).toEqual({ role: 'USER', admin_role: null, admin_role_id: null });
    expect(m.writes.deleteMany[0].where).toEqual({ user_id: 'usr_target', role: 'ADMIN' });
    expect(m.writes.audit[0]).toMatchObject({ action: 'REVOKE_ADMIN_ACCESS' });
  });
});

describe('custom role definitions', () => {
  it('creates a role with a cleaned name and known sections, and audits it', async () => {
    const m = mockTransaction(null);
    restore = m.restore;
    const role = await createRoleDefinition(actor, { name: '  Finance   Team ', permissions: ['FINANCE', 'FINANCE', 'AUDIT_LOGS'] });
    expect(m.writes.roleCreate[0]).toEqual({ name: 'Finance Team', description: '', permissions: ['FINANCE', 'AUDIT_LOGS'], created_by: 'usr_super' });
    expect(role.member_count).toBe(0);
    expect(m.writes.audit[0]).toMatchObject({ action: 'CREATE_ADMIN_ROLE', target_type: 'ADMIN_ROLE' });
  });

  it('rejects built-in names, duplicates and roles with no sections', async () => {
    const m = mockTransaction(null, [], { role_fin: { role_id: 'role_fin', name: 'Finance' } });
    restore = m.restore;
    await expect(createRoleDefinition(actor, { name: 'super admin', permissions: ['FINANCE'] })).rejects.toMatchObject({ statusCode: 409 });
    await expect(createRoleDefinition(actor, { name: 'FINANCE', permissions: ['FINANCE'] })).rejects.toMatchObject({ statusCode: 409 });
    await expect(createRoleDefinition(actor, { name: 'Support', permissions: [] })).rejects.toMatchObject({ statusCode: 400 });
    await expect(createRoleDefinition(actor, { name: 'S', permissions: ['USERS'] })).rejects.toMatchObject({ statusCode: 400 });
    expect(m.writes.roleCreate).toHaveLength(0);
  });

  it('will not delete a role that is still given to someone', async () => {
    let m = mockTransaction(null, [], { role_fin: { role_id: 'role_fin', name: 'Finance', _count: { members: 2 } } });
    await expect(deleteRoleDefinition(actor, 'role_fin')).rejects.toMatchObject({ statusCode: 409 });
    expect(m.writes.roleDelete).toHaveLength(0);
    m.restore();

    m = mockTransaction(null, [], { role_fin: { role_id: 'role_fin', name: 'Finance', _count: { members: 0 } } });
    restore = m.restore;
    await deleteRoleDefinition(actor, 'role_fin');
    expect(m.writes.roleDelete).toHaveLength(1);
    expect(m.writes.audit[0]).toMatchObject({ action: 'DELETE_ADMIN_ROLE' });
  });
});

describe('partner onboarding keeps admin access', () => {
  it('marks travellers as hosts but never overwrites an admin account role', async () => {
    const original = prisma.user.updateMany;
    const calls: any[] = [];
    prisma.user.updateMany = (async (args: any) => { calls.push(args); return { count: 1 }; }) as any;
    try {
      await markPartnerAccount('usr_any');
      expect(calls[0]).toEqual({
        where: { user_id: 'usr_any', NOT: { role: { equals: 'ADMIN', mode: 'insensitive' } } },
        data: { role: 'HOST' },
      });
    } finally {
      prisma.user.updateMany = original;
    }
  });
});

describe('admin API with custom roles', () => {
  async function asUser(record: Record<string, unknown>, run: (token: string) => Promise<void>) {
    const original = prisma.user.findUnique;
    prisma.user.findUnique = (async ({ where }: any) => (where.user_id === record.user_id ? record : null)) as any;
    try {
      await run(signAccessToken(String(record.user_id), 'target@example.com'));
    } finally {
      prisma.user.findUnique = original;
    }
  }

  it('blocks regular admins from the team API', async () => {
    await asUser(user({ user_id: 'usr_plain_admin', role: 'admin', admin_role: 'ADMIN' }), async token => {
      const app = await buildApp();
      const res = await app.inject({ method: 'GET', url: '/api/admin/team', headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(403);
      expect(res.json().detail).toMatch(/Super Admin/);
    });
  });

  it.each([
    ['an admin account', { role: 'admin' }],
    ['a partner account', { role: 'host', host_profile: { host_id: 'host_own', status: 'draft', bio: '' } }],
  ])('lets a custom role on %s open its sections and nothing else', async (_label, account) => {
    const custom = user({
      user_id: 'usr_auditor',
      ...account,
      admin_role: 'CUSTOM',
      admin_role_id: 'role_audit',
      admin_role_definition: { name: 'Auditor', permissions: ['AUDIT_LOGS'] },
    });
    const originalLogs = prisma.adminAuditLog.findMany;
    prisma.adminAuditLog.findMany = (async () => []) as any;
    try {
      await asUser(custom, async token => {
        const app = await buildApp();
        const headers = { authorization: `Bearer ${token}` };
        expect((await app.inject({ method: 'GET', url: '/api/admin/audit-logs', headers })).statusCode).toBe(200);
        const blocked = await app.inject({ method: 'GET', url: '/api/admin/settings', headers });
        expect(blocked.statusCode).toBe(403);
        expect(blocked.json().detail).toMatch(/doesn't include this section/);
        expect((await app.inject({ method: 'GET', url: '/api/admin/analytics/overview', headers })).statusCode).toBe(403);
      });
    } finally {
      prisma.adminAuditLog.findMany = originalLogs;
    }
  });

  it('still keeps partners without a team role out of the Control Center', async () => {
    await asUser(user({ user_id: 'usr_partner', role: 'host', host_profile: { host_id: 'h1', status: 'approved', bio: '' } }), async token => {
      const app = await buildApp();
      const res = await app.inject({ method: 'GET', url: '/api/admin/audit-logs', headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(403);
    });
  });
});
