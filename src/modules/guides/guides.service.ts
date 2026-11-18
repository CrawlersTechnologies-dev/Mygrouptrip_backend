import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { hasFullAdminAccess } from '../../utils/roles.js';

export interface GuideProfileInput {
  bio?: string;
  languages?: string[];
  certifications?: string[];
  experience_years?: number;
}

export class GuidesService {
  /**
   * Get or initialize guide profile for the current user
   */
  static async getMyGuideProfile(userId: string) {
    let profile = await prisma.guideProfile.findUnique({
      where: { user_id: userId },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
            phone: true,
          },
        },
      },
    });

    if (!profile) {
      profile = await prisma.guideProfile.create({
        data: {
          user_id: userId,
          bio: '',
          languages: ['English', 'Hindi'],
          certifications: [],
          experience_years: 0,
        },
        include: {
          user: {
            select: {
              user_id: true,
              name: true,
              email: true,
              picture: true,
              phone: true,
            },
          },
        },
      });
    }

    return profile;
  }

  /**
   * Update guide profile
   */
  static async updateMyGuideProfile(userId: string, data: GuideProfileInput) {
    const existing = await this.getMyGuideProfile(userId);

    return prisma.guideProfile.update({
      where: { guide_id: existing.guide_id },
      data: {
        ...(data.bio !== undefined ? { bio: data.bio } : {}),
        ...(data.languages !== undefined ? { languages: data.languages } : {}),
        ...(data.certifications !== undefined ? { certifications: data.certifications } : {}),
        ...(data.experience_years !== undefined ? { experience_years: data.experience_years } : {}),
      },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
            phone: true,
          },
        },
      },
    });
  }

  /**
   * Get public guide profile
   */
  static async getPublicGuideProfile(guideId: string) {
    const profile = await prisma.guideProfile.findUnique({
      where: { guide_id: guideId },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            picture: true,
          },
        },
      },
    });

    if (!profile) {
      throw httpError(404, 'Guide profile not found');
    }

    return profile;
  }

  /**
   * Get assignments for a guide
   */
  static async getMyAssignments(userId: string) {
    const profile = await prisma.guideProfile.findUnique({
      where: { user_id: userId },
    });

    if (!profile) {
      return [];
    }

    return prisma.guideAssignment.findMany({
      where: { guide_id: profile.guide_id },
      include: {
        trip: {
          select: {
            trip_id: true,
            name: true,
            travel_date: true,
            travel_time: true,
            start_location: true,
            destination: true,
            cover_url: true,
            status: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  /**
   * Assign a guide to a trip / departure (Operator action)
   */
  static async assignGuideToTrip(tripId: string, guideUserId: string, assignedByUserId: string, roleNote = '') {
    const guideProfile = await prisma.guideProfile.findUnique({
      where: { user_id: guideUserId },
    });

    if (!guideProfile) {
      throw httpError(404, 'Selected user does not have an active Guide Profile');
    }

    const trip = await this.assertCanManageTrip(tripId, assignedByUserId);

    return prisma.guideAssignment.upsert({
      where: {
        guide_id_trip_id: {
          guide_id: guideProfile.guide_id,
          trip_id: tripId,
        },
      },
      create: {
        guide_id: guideProfile.guide_id,
        trip_id: tripId,
        assigned_by: assignedByUserId,
        role_note: roleNote || 'Lead Tour Guide',
      },
      update: {
        role_note: roleNote || 'Lead Tour Guide',
      },
      include: {
        guide: {
          include: {
            user: {
              select: {
                user_id: true,
                name: true,
                email: true,
                picture: true,
                phone: true,
              },
            },
          },
        },
      },
    });
  }

  /**
   * Remove a guide from a trip
   */
  static async removeGuideFromTrip(tripId: string, guideId: string, userId: string) {
    await this.assertCanManageTrip(tripId, userId);

    await prisma.guideAssignment.deleteMany({
      where: {
        trip_id: tripId,
        guide_id: guideId,
      },
    });

    return { success: true, message: 'Guide unassigned from trip' };
  }

  /**
   * Only the trip leader, the trip's host-profile owner, or an admin may manage
   * guides on a trip. Anything else is unauthorized.
   */
  private static async assertCanManageTrip(tripId: string, userId: string) {
    const trip = await prisma.trip.findUnique({
      where: { trip_id: tripId },
      include: { host_profile: { select: { user_id: true } } },
    });

    if (!trip) {
      throw httpError(404, 'Trip not found');
    }

    const actor = await prisma.user.findUnique({
      where: { user_id: userId },
      select: { role: true, admin_role: true, admin_role_id: true },
    });
    const isAdmin = hasFullAdminAccess(actor);
    const isHostOwner = trip.host_profile?.user_id === userId;

    if (trip.leader_id !== userId && !isHostOwner && !isAdmin) {
      throw httpError(403, 'Only the trip leader, the host owner, or an admin can manage guides on this trip');
    }

    return trip;
  }
}
