import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../../shared/database/prisma.client.js';
import { httpError } from '../../../utils/httpError.js';
import { requireAdminUser, requireSuperAdmin } from '../admin.middleware.js';
import { UserRoleUpdateIn } from '../admin.schema.js';
import { removeAdminAccess, setAdminRole } from '../admin-team.service.js';
import { ADMIN_ROLES, isAdminRole, isAdminUser, isOperableHostStatus, normalizeRole } from '../../../utils/roles.js';
import { anonymizeUserAccount } from '../../../services/accountAnonymization.js';
import { revokeAllUserSessions } from '../../auth/session-revocation.service.js';
import { inferBrand, modelWithoutBrand, normalizeBrand, osFamily, splitOsModel } from '../../../utils/deviceLabel.js';

export interface AdminUserListQuery {
  search?: string;
  role?: string;
  status?: string;
  signup?: string;
  mobile?: string;
  device?: string;
  /** Login method used at least once: google | password | email_otp | phone_otp | password_reset */
  login?: string;
  /** Logged in at least once from: app | web */
  via?: string;
  /** Seen on this OS family: android | ios | windows | macos */
  os?: string;
  /** Phone maker, e.g. Samsung, Apple, Xiaomi */
  brand?: string;
}

const OS_PREFIX: Record<string, string> = { android: 'Android', ios: 'iOS', windows: 'Windows', macos: 'macOS' };

function seenOnOs(prefix: string) {
  const match = { os: { startsWith: prefix, mode: 'insensitive' as const } };
  return { OR: [{ login_events: { some: match } }, { analytics_sessions: { some: match } }] };
}

function usedBrand(brand: string) {
  const name = brand.trim().slice(0, 40);
  const startsWith = (prefix: string) => ({ os: { contains: `• ${prefix}`, mode: 'insensitive' as const } });
  const sessionMatch = name.toLowerCase() === 'apple' ? [startsWith('iPhone'), startsWith('iPad')] : [startsWith(name)];
  return {
    OR: [
      { login_events: { some: { device_brand: { equals: name, mode: 'insensitive' as const } } } },
      ...sessionMatch.map((m) => ({ analytics_sessions: { some: m } })),
    ],
  };
}

interface DeviceSource {
  os?: string | null;
  device_model?: string | null;
  device_brand?: string | null;
  device_type?: string | null;
  browser?: string | null;
  platform?: string | null;
  client?: string | null;
  app_version?: string | null;
  at?: Date | string | null;
}

export interface AdminDevice {
  brand: string | null;
  model: string | null;
  os: string | null;
  os_family: string | null;
  kind: 'app' | 'web';
  device_type: string | null;
  browser: string | null;
  app_version: string | null;
  last_seen: Date | string | null;
}

/** Normalises a login event or analytics session into { model, os } (older rows store "Android 14 • Model" in os). */
export function toAdminDevice(src: DeviceSource): AdminDevice {
  const { os, model } = splitOsModel(src.os);
  const isApp =
    src.client === 'app' ||
    ['android', 'ios'].includes(String(src.platform || '').toLowerCase()) ||
    /app/i.test(String(src.browser || ''));
  const fullModel = src.device_model || model;
  const brand = normalizeBrand(src.device_brand) || inferBrand(fullModel);
  return {
    brand,
    model: modelWithoutBrand(fullModel, brand),
    os,
    os_family: osFamily(os),
    kind: isApp ? 'app' : 'web',
    device_type: src.device_type || null,
    browser: src.browser || null,
    app_version: src.app_version || /\bApp v([\w.-]+)/i.exec(String(src.browser || ''))?.[1] || null,
    last_seen: src.at || null,
  };
}

/** Distinct devices (model + OS + app/web), most recently seen first. */
export function distinctDevices(sources: DeviceSource[]): AdminDevice[] {
  const byKey = new Map<string, AdminDevice>();
  for (const d of sources.map(toAdminDevice)) {
    if (!d.os && !d.model) continue;
    const key = `${d.kind}|${(d.model || '').toLowerCase()}|${d.os_family || ''}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, d);
      continue;
    }
    const newer = new Date(d.last_seen || 0).getTime() > new Date(prev.last_seen || 0).getTime();
    const [primary, fallback] = newer ? [d, prev] : [prev, d];
    const merged = { ...primary } as Record<string, unknown>;
    for (const [k, v] of Object.entries(fallback)) if (merged[k] == null && v != null) merged[k] = v;
    byKey.set(key, merged as unknown as AdminDevice);
  }
  return [...byKey.values()].sort((a, b) => new Date(b.last_seen || 0).getTime() - new Date(a.last_seen || 0).getTime());
}

const LOGIN_METHOD_FILTERS: Record<string, string[]> = {
  google: ['google', 'google_link'],
  password: ['password'],
  email_otp: ['email_otp'],
  phone_otp: ['phone_otp'],
  password_reset: ['password_reset'],
};

const LOGIN_EVENT_SELECT = {
  method: true,
  is_signup: true,
  client: true,
  platform: true,
  google_client: true,
  os: true,
  device_model: true,
  device_brand: true,
  created_at: true,
} as const;

/** Prisma `where` for the admin user directory filters; unknown filter values are ignored. */
export function buildAdminUserWhere(q: AdminUserListQuery): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  if (q.role && q.role !== 'all') {
    and.push({ role: { equals: q.role, mode: 'insensitive' } });
  }
  const status = (q.status || '').toUpperCase();
  if (['ACTIVE', 'PENDING_DELETION', 'DELETED'].includes(status)) {
    and.push({ account_status: status });
  }
  if (q.signup && ['email', 'phone', 'google', 'guest'].includes(q.signup)) {
    and.push({ auth_provider: q.signup });
  }
  if (q.mobile === 'with') and.push({ phone: { not: null } });
  else if (q.mobile === 'verified') and.push({ phone: { not: null } }, { phone_verified_at: { not: null } });
  else if (q.mobile === 'unverified') and.push({ phone: { not: null } }, { phone_verified_at: null });
  else if (q.mobile === 'none') and.push({ phone: null });
  if (q.device && ['desktop', 'mobile', 'tablet'].includes(q.device)) {
    and.push({ analytics_sessions: { some: { device_type: q.device } } });
  }
  const loginEvent: Record<string, unknown> = {};
  if (q.login && LOGIN_METHOD_FILTERS[q.login]) loginEvent.method = { in: LOGIN_METHOD_FILTERS[q.login] };
  if (q.via === 'app' || q.via === 'web') loginEvent.client = q.via;
  if (Object.keys(loginEvent).length) and.push({ login_events: { some: loginEvent } });
  if (q.os && OS_PREFIX[q.os]) and.push(seenOnOs(OS_PREFIX[q.os]));
  if (q.brand && q.brand !== 'all' && /^[\p{L}\p{N} .&-]{1,40}$/u.test(q.brand.trim())) and.push(usedBrand(q.brand));
  if (q.search && q.search.trim()) {
    const term = q.search.trim().slice(0, 100);
    const digits = term.replace(/\D/g, '');
    and.push({
      OR: [
        { name: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
        // Phones are stored as E.164, so "98765 43210" or "+91-98765..." match by digits.
        { phone: { contains: digits.length >= 4 ? digits : term } },
        { city: { contains: term, mode: 'insensitive' } },
        { user_id: term },
      ],
    });
  }
  return and.length ? { AND: and } : {};
}

/** Full profile for the admin user view. Never exposes password hashes or Google ids. */
export async function getAdminUserProfile(userId: string) {
  const user = await prisma.user.findUnique({
    where: { user_id: userId },
    select: {
      user_id: true,
      name: true,
      email: true,
      email_verified: true,
      phone: true,
      phone_verified_at: true,
      picture: true,
      role: true,
      auth_provider: true,
      google_sub: true,
      gender: true,
      theme: true,
      hidden_features: true,
      profile_completed_at: true,
      created_at: true,
      last_login_at: true,
      account_status: true,
      deletion_requested_at: true,
      deletion_scheduled_at: true,
      deletion_reason: true,
      deleted_at: true,
      city: true,
      district: true,
      state: true,
      country: true,
      timezone: true,
      location_updated_at: true,
      share_location: true,
      host_profile: { select: { host_id: true, display_name: true, status: true, professional_type: true, logo_url: true } },
      user_attribution: true,
      analytics_sessions: {
        take: 20,
        orderBy: { last_active_at: 'desc' },
        select: { session_id: true, device_type: true, browser: true, os: true, source: true, created_at: true, last_active_at: true },
      },
      login_events: { take: 50, orderBy: { created_at: 'desc' }, select: { ...LOGIN_EVENT_SELECT, device_type: true, browser: true, app_version: true } },
      memberships: {
        take: 6,
        orderBy: { joined_at: 'desc' },
        select: {
          role: true,
          joined_at: true,
          trip: { select: { trip_id: true, name: true, destination: true, travel_date: true, end_date: true, status: true, cover_url: true } },
        },
      },
      _count: {
        select: {
          owned_trips: true,
          memberships: true,
          bookings: true,
          event_bookings: true,
          trip_posts: true,
          gallery_images: true,
          chat_messages: true,
        },
      },
    },
  });
  if (!user) throw httpError(404, 'User not found');

  const loginGroups = await prisma.userLoginEvent.groupBy({
    by: ['method', 'client'],
    where: { user_id: userId },
    _count: { _all: true },
    _max: { created_at: true },
  });

  const { google_sub, hidden_features, memberships, _count, login_events, analytics_sessions, ...rest } = user;
  const devices = distinctDevices([
    ...login_events.map((e) => ({ ...e, at: e.created_at })),
    ...analytics_sessions.map((s) => ({ ...s, at: s.last_active_at || s.created_at })),
  ]);
  const hf = (hidden_features && typeof hidden_features === 'object' && !Array.isArray(hidden_features) ? hidden_features : {}) as Record<string, unknown>;
  const travelStyle = Array.isArray(hf.travel_style) ? hf.travel_style : typeof hf.travel_style === 'string' ? [hf.travel_style] : [];

  return {
    user: {
      ...rest,
      analytics_sessions: analytics_sessions.slice(0, 10),
      google_linked: Boolean(google_sub),
      bio: typeof hf.bio === 'string' ? hf.bio : '',
      location: typeof hf.location === 'string' && hf.location ? hf.location : [rest.city, rest.state, rest.country].filter(Boolean).join(', '),
      travel_style: travelStyle.filter((s): s is string => typeof s === 'string'),
    },
    stats: {
      trips_led: _count.owned_trips,
      trips_joined: _count.memberships,
      bookings: _count.bookings + _count.event_bookings,
      posts: _count.trip_posts,
      photos: _count.gallery_images,
      messages: _count.chat_messages,
    },
    recent_trips: memberships.map((m) => ({ ...m.trip, member_role: m.role, joined_at: m.joined_at })),
    login_events: login_events.slice(0, 20),
    devices,
    login_summary: loginGroups
      .map((g) => ({ method: g.method, client: g.client, count: g._count._all, last_at: g._max.created_at }))
      .sort((a, b) => b.count - a.count),
  };
}

/** Users per phone maker, from login events and (for older users) "OS • Brand Model" session labels. */
export async function topPhoneBrands(limit = 12): Promise<Array<{ brand: string; users: number }>> {
  const rows = await prisma.$queryRawUnsafe<Array<{ user_id: string; brand: string | null; model: string | null }>>(
    `SELECT DISTINCT user_id, device_brand AS brand, device_model AS model
       FROM user_login_events
      WHERE device_brand IS NOT NULL OR device_model IS NOT NULL
     UNION
     SELECT DISTINCT user_id, NULL AS brand, split_part(os, ' • ', 2) AS model
       FROM analytics_sessions
      WHERE user_id IS NOT NULL AND os LIKE '%•%'`
  );
  const usersByBrand = new Map<string, Set<string>>();
  for (const r of rows) {
    const brand = normalizeBrand(r.brand) || inferBrand(r.model);
    if (!brand) continue;
    if (!usersByBrand.has(brand)) usersByBrand.set(brand, new Set());
    usersByBrand.get(brand)!.add(r.user_id);
  }
  return [...usersByBrand.entries()]
    .map(([brand, users]) => ({ brand, users: users.size }))
    .sort((a, b) => b.users - a.users || a.brand.localeCompare(b.brand))
    .slice(0, limit);
}

export async function adminUsersRoutes(app: FastifyInstance): Promise<void> {
  // User Management
  app.get('/users', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as AdminUserListQuery & { page?: string; limit?: string };
    const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
    const limit = Math.max(1, Math.min(parseInt(q.limit || '20', 10) || 20, 100));
    const skip = (page - 1) * limit;
    const where = buildAdminUserWhere(q);

    const googleEvent = { method: { in: LOGIN_METHOD_FILTERS.google } };
    const [total, statusGroups, withMobile, verifiedMobile, rawUsers, googleUsers, googleApp, googleWeb, appUsers, webUsers, androidUsers, iosUsers] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.groupBy({ by: ['account_status'], _count: { _all: true } }),
      prisma.user.count({ where: { phone: { not: null } } }),
      prisma.user.count({ where: { phone: { not: null }, phone_verified_at: { not: null } } }),
      prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        select: {
          user_id: true,
          phone: true,
          phone_verified_at: true,
          email: true,
          name: true,
          role: true,
          picture: true,
          city: true,
          state: true,
          created_at: true,
          email_verified: true,
          account_status: true,
          auth_provider: true,
          google_sub: true,
          last_login_at: true,
          deletion_requested_at: true,
          deletion_scheduled_at: true,
          deletion_reason: true,
          deactivated_at: true,
          deleted_at: true,
          login_events: { take: 1, orderBy: { created_at: 'desc' }, select: LOGIN_EVENT_SELECT },
          user_attribution: {
            select: {
              first_source: true,
              first_medium: true,
              first_campaign: true,
              first_landing_page: true,
              first_referrer: true,
              last_source: true,
              last_medium: true,
              last_campaign: true,
              last_landing_page: true,
              last_referrer: true,
            },
          },
          analytics_sessions: {
            take: 5,
            orderBy: { last_active_at: 'desc' },
            select: {
              session_id: true,
              device_type: true,
              browser: true,
              os: true,
              source: true,
              medium: true,
              campaign: true,
              landing_page: true,
              created_at: true,
              last_active_at: true,
            },
          },
        },
      }),
      prisma.user.count({ where: { google_sub: { not: null } } }),
      prisma.user.count({ where: { login_events: { some: { ...googleEvent, client: 'app' } } } }),
      prisma.user.count({ where: { login_events: { some: { ...googleEvent, client: 'web' } } } }),
      prisma.user.count({ where: { login_events: { some: { client: 'app' } } } }),
      prisma.user.count({ where: { login_events: { some: { client: 'web' } } } }),
      prisma.user.count({ where: seenOnOs('Android') }),
      prisma.user.count({ where: seenOnOs('iOS') }),
    ]);

    const users = rawUsers.map((u) => {
      const ev = u.login_events[0];
      const sess = u.analytics_sessions[0];
      const source = ev ? { ...ev, at: ev.created_at } : sess ? { ...sess, at: sess.last_active_at || sess.created_at } : null;
      let device = source ? toAdminDevice(source) : null;
      if (device && !device.model && sess) {
        const fromSession = toAdminDevice({ ...sess, at: sess.last_active_at });
        if (fromSession.os_family === device.os_family) {
          device = { ...device, model: fromSession.model, brand: device.brand || fromSession.brand };
        }
      }
      return { ...u, device };
    });

    const byStatus = Object.fromEntries(statusGroups.map((g) => [g.account_status, g._count._all]));
    const summary = {
      all: statusGroups.reduce((sum, g) => sum + g._count._all, 0),
      active: byStatus.ACTIVE || 0,
      pending_deletion: byStatus.PENDING_DELETION || 0,
      deleted: byStatus.DELETED || 0,
      with_mobile: withMobile,
      verified_mobile: verifiedMobile,
      google_linked: googleUsers,
      google_app: googleApp,
      google_web: googleWeb,
      app_logins: appUsers,
      web_logins: webUsers,
      android_users: androidUsers,
      ios_users: iosUsers,
      brands: await topPhoneBrands(),
    };

    return { total, page, limit, pages: Math.ceil(total / limit), users, summary };
  });

  app.get('/users/:userId', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const { userId } = request.params as { userId: string };
    return getAdminUserProfile(userId);
  });

  // Legacy endpoint; admin access is now managed through the Super Admin team routes.
  app.put('/users/:userId/role', async (request: FastifyRequest) => {
    const admin = requireSuperAdmin(request);
    const { userId } = request.params as { userId: string };
    const { role } = UserRoleUpdateIn.parse(request.body);

    if (isAdminRole(role)) {
      await setAdminRole(admin, userId, { adminRole: ADMIN_ROLES.ADMIN }, request.ip || '');
    } else {
      await removeAdminAccess(admin, userId, request.ip || '');
    }
    return { ok: true, user_id: userId, role: normalizeRole(role) };
  });

  app.delete('/users/:userId', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { userId } = request.params as { userId: string };

    if (admin.user_id === userId) {
      throw httpError(400, 'Cannot delete your own admin account');
    }

    const targetUser = await prisma.user.findUnique({
      where: { user_id: userId },
    });
    if (!targetUser) {
      throw httpError(404, 'User not found');
    }

    // B18: admin accounts are never removed from this screen. Admin access is
    // revoked first through the Super-Admin-only team routes, which also refuse
    // to remove the last Super Admin.
    if (isAdminUser(targetUser)) {
      throw httpError(
        403,
        'This user has admin access. A Super Admin must remove their admin access from Admin Team before the account can be deleted.'
      );
    }
    if (targetUser.account_status === 'DELETED') {
      return { ok: true, message: 'User account is already deleted' };
    }

    // B15: an operator's business must be closed before the owner account goes.
    const userHostProfile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      select: { host_id: true, status: true, display_name: true },
    });
    if (userHostProfile && isOperableHostStatus(userHostProfile.status)) {
      throw httpError(
        409,
        `This user owns the active business "${userHostProfile.display_name || userHostProfile.host_id}". Suspend or block the business first; its bookings and payouts are kept.`
      );
    }

    // B15: anonymise instead of hard-deleting. A hard delete cascaded to the
    // user's bookings, tickets, host profile, tours, departures and payouts.
    await prisma.$transaction(async (tx) => {
      await anonymizeUserAccount(tx, targetUser, { completedBy: `admin:${admin.user_id}` });
      await tx.userRole.deleteMany({ where: { user_id: userId } });

      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'DELETE_USER',
          target_type: 'USER',
          target_id: userId,
          details: `Admin anonymised user ${targetUser.name || '(unnamed)'} (${targetUser.email || targetUser.phone || userId}); bookings and payment records preserved`,
        },
      });
    });

    await revokeAllUserSessions(userId).catch(() => { });

    return { ok: true, message: 'User account deleted (personal data removed; booking and payment records kept)' };
  });

  // Account Deletion Requests Admin Management
  app.get('/deletion-requests', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { search?: string; status?: string; page?: string; limit?: string };
    const page = Math.max(1, parseInt(q.page || '1', 10));
    const limit = Math.max(1, Math.min(parseInt(q.limit || '20', 10), 100));
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};
    if (q.status && q.status !== 'all') {
      where.status = q.status;
    }
    if (q.search && q.search.trim()) {
      const term = q.search.trim();
      where.OR = [
        { reason: { contains: term, mode: 'insensitive' } },
        { user: { name: { contains: term, mode: 'insensitive' } } },
        { user: { email: { contains: term, mode: 'insensitive' } } },
      ];
    }

    const [total, requests] = await Promise.all([
      prisma.accountDeletionRequest.count({ where }),
      prisma.accountDeletionRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { requested_at: 'desc' },
        include: {
          user: {
            select: {
              user_id: true,
              name: true,
              email: true,
              role: true,
              account_status: true,
              deletion_requested_at: true,
              deletion_scheduled_at: true,
              _count: {
                select: {
                  community_events: true,
                  event_bookings: true,
                },
              },
            },
          },
        },
      }),
    ]);

    return {
      total,
      page,
      limit,
      total_pages: Math.ceil(total / limit),
      requests,
    };
  });

  app.post('/deletion-requests/:deletion_id/cancel', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { deletion_id } = request.params as { deletion_id: string };

    const reqRecord = await prisma.accountDeletionRequest.findUnique({
      where: { deletion_id },
      include: { user: true },
    });
    if (!reqRecord) throw httpError(404, 'Account deletion request not found');

    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.accountDeletionRequest.update({
        where: { deletion_id },
        data: {
          status: 'cancelled',
          cancelled_at: now,
          cancelled_by: admin.user_id,
        },
      });

      await tx.user.update({
        where: { user_id: reqRecord.user_id },
        data: {
          account_status: 'ACTIVE',
          deletion_requested_at: null,
          deletion_scheduled_at: null,
          deletion_reason: null,
          deactivated_at: null,
        },
      });

      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'CANCEL_ACCOUNT_DELETION',
          target_type: 'USER',
          target_id: reqRecord.user_id,
          details: `Admin cancelled deletion request ${deletion_id} and restored user active status`,
        },
      });
    });

    return { ok: true, message: 'Deletion request cancelled and user account reactivated.' };
  });

  app.post('/deletion-requests/:deletion_id/trigger-now', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { deletion_id } = request.params as { deletion_id: string };

    const reqRecord = await prisma.accountDeletionRequest.findUnique({
      where: { deletion_id },
      include: { user: true },
    });
    if (!reqRecord) throw httpError(404, 'Account deletion request not found');

    const now = new Date();
    const targetUserId = reqRecord.user_id;

    await prisma.$transaction(async (tx) => {
      await tx.accountDeletionRequest.update({
        where: { deletion_id },
        data: {
          status: 'completed',
          completed_at: now,
          completed_by: admin.user_id,
        },
      });

      const anonymizedEmail = `deleted_${targetUserId}@deleted.mygrouptrip.local`;
      await tx.user.update({
        where: { user_id: targetUserId },
        data: {
          name: reqRecord.user?.name || 'Deleted User',
          email: anonymizedEmail,
          password_hash: null,
          picture: '',
          google_sub: null,
          phone: null,
          account_status: 'DELETED',
          deleted_at: now,
        },
      });

      await tx.userSession.deleteMany({ where: { user_id: targetUserId } });

      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'TRIGGER_IMMEDIATE_ACCOUNT_ANONYMIZATION',
          target_type: 'USER',
          target_id: targetUserId,
          details: `Admin triggered immediate anonymization and deletion for user ${targetUserId}`,
        },
      });
    });

    await revokeAllUserSessions(targetUserId);

    return { ok: true, message: 'User account has been immediately anonymized and marked DELETED.' };
  });
}
