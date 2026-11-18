import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { resolveSecureUrl } from '../../utils/storage.js';
import {
  BUSINESS_ROLES,
  MEMBER_STATUSES,
  isBusinessRole,
  isLockedHostStatus,
  isMemberStatus,
  normalizeRole,
  type BusinessRole,
} from '../../utils/roles.js';

export type { BusinessRole };

/** Runtime whitelist — prevents mass-assignment of arbitrary role strings. */
export { BUSINESS_ROLES, MEMBER_STATUSES, isBusinessRole };

export type BusinessAction =
  | 'TEAM_VIEW'
  | 'TEAM_MANAGE'
  | 'FINANCE_VIEW'
  | 'FINANCE_MANAGE'
  | 'KYC_VIEW'
  | 'KYC_MANAGE'
  | 'PROFILE_MANAGE'
  | 'TOUR_CREATE'
  | 'TOUR_UPDATE'
  | 'TOUR_DELETE'
  | 'DEPARTURE_SCHEDULE'
  | 'DEPARTURE_STATUS'
  | 'DEPARTURE_OPERATE'
  | 'BOOKING_VIEW'
  | 'BOOKING_MANAGE';

export const ROLE_CAPABILITY_MATRIX: Record<BusinessRole, Set<BusinessAction>> = {
  OWNER: new Set<BusinessAction>([
    'TEAM_VIEW', 'TEAM_MANAGE',
    'FINANCE_VIEW', 'FINANCE_MANAGE',
    'KYC_VIEW', 'KYC_MANAGE',
    'PROFILE_MANAGE',
    'TOUR_CREATE', 'TOUR_UPDATE', 'TOUR_DELETE',
    'DEPARTURE_SCHEDULE', 'DEPARTURE_STATUS', 'DEPARTURE_OPERATE',
    'BOOKING_VIEW', 'BOOKING_MANAGE',
  ]),
  ADMIN: new Set<BusinessAction>([
    'TEAM_VIEW', 'TEAM_MANAGE',
    'FINANCE_VIEW', 'FINANCE_MANAGE',
    'KYC_VIEW', 'KYC_MANAGE',
    'PROFILE_MANAGE',
    'TOUR_CREATE', 'TOUR_UPDATE', 'TOUR_DELETE',
    'DEPARTURE_SCHEDULE', 'DEPARTURE_STATUS', 'DEPARTURE_OPERATE',
    'BOOKING_VIEW', 'BOOKING_MANAGE',
  ]),
  MANAGER: new Set<BusinessAction>([
    'TEAM_VIEW',
    'TOUR_CREATE', 'TOUR_UPDATE',
    'DEPARTURE_SCHEDULE', 'DEPARTURE_STATUS', 'DEPARTURE_OPERATE',
    'BOOKING_VIEW', 'BOOKING_MANAGE',
  ]),
  STAFF: new Set<BusinessAction>([
    'DEPARTURE_OPERATE',
    'BOOKING_VIEW',
  ]),
  FINANCE: new Set<BusinessAction>([
    'FINANCE_VIEW', 'FINANCE_MANAGE',
    'BOOKING_VIEW',
  ]),
};

export class BusinessTeamService {
  /**
   * Evaluates if a given role possesses the specified business action capability.
   */
  static hasCapability(role: BusinessRole, action: BusinessAction): boolean {
    const capabilities = ROLE_CAPABILITY_MATRIX[role];
    return capabilities ? capabilities.has(action) : false;
  }

  /**
   * Resolves the caller's effective role within a business entity.
   * Direct profile owner resolves to 'OWNER'.
   * Active business members resolve to their assigned role.
   * Inactive or non-members resolve to null.
   */
  static async resolveCallerRole(hostId: string, userId: string) {
    let profile = await prisma.hostProfile.findUnique({
      where: { host_id: hostId },
      include: {
        members: {
          where: { user_id: userId, status: 'ACTIVE' },
        },
      },
    }).catch(() => null);

    if (!profile) {
      profile = await prisma.hostProfile.findFirst({
        where: { host_id: hostId },
        include: {
          members: {
            where: { user_id: userId, status: 'ACTIVE' },
          },
        },
      }).catch(() => null);
    }

    if (!profile) {
      throw httpError(404, 'Business entity not found');
    }

    if (profile.user_id === userId) {
      // A suspended/rejected host's access has been revoked — mirror the KYC
      // lock so they cannot keep exercising business-team / finance powers.
      if (isLockedHostStatus(profile.status)) {
        throw httpError(403, 'Your business account is currently suspended. Contact support.');
      }
      return { profile, role: 'OWNER' as BusinessRole, isDirectOwner: true };
    }

    const member = profile.members?.[0];
    if (!member) {
      return { profile, role: null, isDirectOwner: false };
    }

    // Never trust a stored role that is not in the whitelist — treat it as no
    // access rather than degrading into a capability escape. Normalize to the
    // canonical uppercase form so capability lookups always succeed.
    const role = isBusinessRole(member.role) ? (normalizeRole(member.role) as BusinessRole) : null;
    return { profile, role, isDirectOwner: false };
  }

  /**
   * Asserts that the requesting user has the capability to perform an action.
   * Throws 403 Forbidden if unauthorized.
   */
  static async assertPermission(hostId: string, userId: string, action: BusinessAction) {
    const { profile, role } = await this.resolveCallerRole(hostId, userId);

    if (!role) {
      throw httpError(403, 'Unauthorized: Insufficient business permissions');
    }

    if (!this.hasCapability(role, action)) {
      throw httpError(403, `Forbidden: Role ${role} is not permitted to perform ${action}`);
    }

    return profile;
  }

  /**
   * Helper to verify that the requesting user is an active member of the business
   * with appropriate administrative privileges (OWNER or ADMIN).
   */
  static async verifyBusinessAdmin(hostId: string, userId: string) {
    return this.assertPermission(hostId, userId, 'TEAM_MANAGE');
  }

  /**
   * Helper to verify that the requesting user has financial management privileges (OWNER, ADMIN, or FINANCE).
   */
  static async verifyBusinessFinance(hostId: string, userId: string) {
    const { profile, role } = await this.resolveCallerRole(hostId, userId);
    if (!role) {
      throw httpError(403, 'Unauthorized: Insufficient business permissions');
    }
    if (!this.hasCapability(role, 'FINANCE_MANAGE')) {
      throw httpError(403, 'Unauthorized: Insufficient financial management permissions');
    }
    return profile;
  }

  /**
   * Helper to verify that the requesting user has operational privileges for a business.
   * Enforces role capability matrix when a specific action is requested (defaults to DEPARTURE_OPERATE).
   */
  static async verifyBusinessOperator(hostId: string, userId: string, action: BusinessAction = 'DEPARTURE_OPERATE') {
    const { profile, role } = await this.resolveCallerRole(hostId, userId);
    if (!role) {
      throw httpError(403, 'Unauthorized: Insufficient operational management permissions');
    }
    if (!this.hasCapability(role, action)) {
      throw httpError(403, `Forbidden: Role ${role} is not permitted to perform ${action}`);
    }
    return profile;
  }

  /**
   * Helper to resolve the business profile for a user from their direct ownership
   * or active membership.
   */
  static async resolveUserBusiness(userId: string) {
    let directProfile = await prisma.hostProfile.findUnique({
      where: { user_id: userId },
    }).catch(() => null);

    if (!directProfile) {
      directProfile = await prisma.hostProfile.findFirst({
        where: { user_id: userId },
      }).catch(() => null);
    }

    if (directProfile) {
      return directProfile;
    }

    const membership = await prisma.businessMember.findFirst({
      where: { user_id: userId, status: 'ACTIVE' },
      include: { host: true },
    }).catch(() => null);
    if (membership?.host) {
      return membership.host;
    }

    throw httpError(404, 'No business profile or active membership found for the authenticated user');
  }

  /**
   * List all team members for a business
   */
  static async listMembers(hostId: string, userId: string) {
    await this.assertPermission(hostId, userId, 'TEAM_VIEW');

    return prisma.businessMember.findMany({
      where: { host_id: hostId },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
          },
        },
      },
      orderBy: { created_at: 'asc' },
    });
  }

  /**
   * Invite / Add a new member to the business team
   */
  static async addMember(
    hostId: string,
    actingUserId: string,
    payload: { user_email: string; role: BusinessRole }
  ) {
    const profile = await this.assertPermission(hostId, actingUserId, 'TEAM_MANAGE');

    if (!payload || typeof payload.user_email !== 'string' || !payload.user_email.trim()) {
      throw httpError(400, 'A user email is required to invite a team member');
    }

    const role = normalizeRole(payload.role ?? 'STAFF') as BusinessRole;
    if (!isBusinessRole(role)) {
      throw httpError(400, `Invalid business role. Allowed: ${BUSINESS_ROLES.join(', ')}`);
    }

    if (role === 'OWNER' && profile.user_id !== actingUserId) {
      throw httpError(403, 'Only the primary business owner can assign the OWNER role');
    }

    const targetUser = await prisma.user.findUnique({
      where: { email: payload.user_email.trim().toLowerCase() },
    });

    if (!targetUser) {
      throw httpError(404, 'User with specified email does not exist on MyGroupTrip');
    }

    if (targetUser.user_id === profile.user_id) {
      throw httpError(400, 'You cannot invite yourself; you are already the agency owner.');
    }

    const existingMember = await prisma.businessMember.findUnique({
      where: {
        host_id_user_id: {
          host_id: hostId,
          user_id: targetUser.user_id,
        },
      },
    });

    if (existingMember) {
      throw httpError(400, 'User is already a member of this business team');
    }

    return prisma.businessMember.create({
      data: {
        host_id: hostId,
        user_id: targetUser.user_id,
        role,
        status: 'ACTIVE',
      },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
          },
        },
      },
    });
  }

  /**
   * Update the role or status of a team member
   */
  static async updateMember(
    hostId: string,
    actingUserId: string,
    targetUserId: string,
    payload: { role?: BusinessRole; status?: 'ACTIVE' | 'INVITED' | 'SUSPENDED' }
  ) {
    const profile = await this.assertPermission(hostId, actingUserId, 'TEAM_MANAGE');

    if (payload.role !== undefined) {
      if (!isBusinessRole(payload.role)) {
        throw httpError(400, `Invalid business role. Allowed: ${BUSINESS_ROLES.join(', ')}`);
      }
      payload.role = normalizeRole(payload.role) as BusinessRole;
      if (payload.role !== 'OWNER' && targetUserId === profile.user_id) {
        throw httpError(400, 'Cannot demote the primary business owner');
      }
    }

    if (payload.status !== undefined && !isMemberStatus(payload.status)) {
      throw httpError(400, `Invalid member status. Allowed: ${MEMBER_STATUSES.join(', ')}`);
    }

    if (payload.role === 'OWNER' && profile.user_id !== actingUserId) {
      throw httpError(403, 'Only the primary business owner can assign the OWNER role');
    }

    const updated = await prisma.businessMember.update({
      where: {
        host_id_user_id: {
          host_id: hostId,
          user_id: targetUserId,
        },
      },
      data: {
        ...(payload.role ? { role: payload.role } : {}),
        ...(payload.status ? { status: payload.status } : {}),
      },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
          },
        },
      },
    });

    const { AgencyDashboardService } = await import('../agency/agency-dashboard.service.js');
    await AgencyDashboardService.invalidateDashboardCache(hostId).catch(() => {});
    await AgencyDashboardService.invalidateDashboardCache(targetUserId).catch(() => {});

    return updated;
  }

  /**
   * Remove a member from the business team
   */
  static async removeMember(hostId: string, actingUserId: string, targetUserId: string) {
    const profile = await this.assertPermission(hostId, actingUserId, 'TEAM_MANAGE');

    if (profile.user_id === targetUserId) {
      throw httpError(400, 'Cannot remove the primary business owner');
    }

    await prisma.businessMember.delete({
      where: {
        host_id_user_id: {
          host_id: hostId,
          user_id: targetUserId,
        },
      },
    });

    const { AgencyDashboardService } = await import('../agency/agency-dashboard.service.js');
    await AgencyDashboardService.invalidateDashboardCache(hostId).catch(() => {});
    await AgencyDashboardService.invalidateDashboardCache(targetUserId).catch(() => {});

    return { success: true, message: 'Team member removed successfully' };
  }

  /**
   * List all business entities the current user belongs to (for workspace switching)
   */
  static async listMyMemberships(userId: string) {
    const memberships = await prisma.businessMember.findMany({
      where: { user_id: userId, status: 'ACTIVE' },
      include: {
        host: {
          select: {
            host_id: true,
            display_name: true,
            legal_business_name: true,
            professional_type: true,
            status: true,
            logo_url: true,
            city: true,
            state: true,
            country: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    return memberships.map((m) => ({
      membership_id: m.id,
      role: m.role as BusinessRole,
      status: m.status,
      business: {
        business_id: m.host.host_id,
        business_category: m.host.professional_type || 'TOUR_OPERATOR',
        display_name: m.host.display_name,
        legal_business_name: m.host.legal_business_name,
        professional_type: m.host.professional_type,
        status: m.host.status,
        logo_url: m.host.logo_url,
        city: m.host.city,
        state: m.host.state,
        country: m.host.country,
      },
    }));
  }

  /**
   * Get Business KYC details
   */
  static async getBusinessKyc(hostId: string, userId: string) {
    const profile = await this.assertPermission(hostId, userId, 'KYC_VIEW');

    const kyc = await prisma.hostKyc.findUnique({
      where: { host_id: hostId },
    });

    // Sign documents on request only — permanent DB fields hold plain keys.
    const allowedOwners = [hostId, profile.user_id];
    const [panDocUrl, gstinDocUrl] = await Promise.all([
      resolveSecureUrl(kyc?.pan_card_url, allowedOwners, 900),
      resolveSecureUrl(kyc?.gst_doc_url, allowedOwners, 900),
    ]);

    return {
      host_id: hostId,
      business_id: hostId,
      legal_business_name: profile.legal_business_name || '',
      pan_number: kyc?.pan_number || '',
      pan_status: kyc?.pan_status || (kyc?.pan_number ? 'pending' : 'not_submitted'),
      gstin: kyc?.gst_number || '',
      gstin_status: kyc?.has_gstin ? 'verified' : (kyc?.gst_number ? 'pending' : 'not_submitted'),
      pan_doc_url: panDocUrl,
      gstin_doc_url: gstinDocUrl,
      status: profile.status,
    };
  }

  /**
   * Update Business KYC details
   */
  static async updateBusinessKyc(
    hostId: string,
    userId: string,
    payload: { pan_number?: string; gstin?: string; gst_number?: string; has_gstin?: boolean; legal_business_name?: string }
  ) {
    const profile = await this.assertPermission(hostId, userId, 'KYC_MANAGE');

    const cleanPan = (payload.pan_number || '').trim().toUpperCase();
    const cleanGst = (payload.gstin || payload.gst_number || '').trim().toUpperCase();

    if (payload.legal_business_name) {
      await prisma.hostProfile.update({
        where: { host_id: hostId },
        data: { legal_business_name: payload.legal_business_name },
      });
    }

    const kyc = await prisma.hostKyc.upsert({
      where: { host_id: hostId },
      create: {
        host_id: hostId,
        user_id: profile.user_id,
        pan_number: cleanPan || null,
        pan_status: cleanPan ? 'pending' : 'not_submitted',
        gst_number: cleanGst || null,
        has_gstin: Boolean(cleanGst),
      },
      update: {
        ...(cleanPan ? { pan_number: cleanPan } : {}),
        ...(cleanGst ? { gst_number: cleanGst, has_gstin: true } : {}),
      },
    });

    return {
      success: true,
      message: 'KYC documents updated successfully',
      kyc,
    };
  }
}


