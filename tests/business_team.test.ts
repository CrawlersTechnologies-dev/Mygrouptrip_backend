import { describe, it, expect } from 'vitest';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Business Team Module & Multi-Tenancy Verification', () => {
  const mockHostProfile = {
    host_id: 'host_biz_1',
    user_id: 'user_owner_1',
    display_name: 'Apex Travel Co',
    status: 'approved',
    members: [
      { id: 'bm_1', host_id: 'host_biz_1', user_id: 'user_admin_1', role: 'ADMIN', status: 'ACTIVE' },
    ],
  };

  it('[BIZ-001] verifyBusinessAdmin permits owner and business admins, rejects non-admins', async () => {
    const origFindUnique = prisma.hostProfile.findUnique;

    prisma.hostProfile.findUnique = (async ({ where, include }: any) => {
      if (where.host_id === 'host_biz_1') {
        const targetUserId = include?.members?.where?.user_id;
        const matchingMembers = mockHostProfile.members.filter((m) => m.user_id === targetUserId);
        return {
          ...mockHostProfile,
          members: matchingMembers,
        };
      }
      return null;
    }) as any;

    try {
      // 1. Direct Owner Access
      const ownerRes = await BusinessTeamService.verifyBusinessAdmin('host_biz_1', 'user_owner_1');
      expect(ownerRes.host_id).toBe('host_biz_1');

      // 2. Team Admin Access
      const adminRes = await BusinessTeamService.verifyBusinessAdmin('host_biz_1', 'user_admin_1');
      expect(adminRes.host_id).toBe('host_biz_1');

      // 3. Unauthorized User
      await expect(
        BusinessTeamService.verifyBusinessAdmin('host_biz_1', 'user_random_stranger')
      ).rejects.toThrow('Unauthorized: Insufficient business permissions');
    } finally {
      prisma.hostProfile.findUnique = origFindUnique;
    }
  });

  it('[BIZ-002] listMembers returns team members with associated user profiles', async () => {
    const origFindUnique = prisma.hostProfile.findUnique;
    const origMemberFindMany = prisma.businessMember.findMany;

    const mockMembers = [
      {
        id: 'bm_1',
        host_id: 'host_biz_1',
        user_id: 'user_owner_1',
        role: 'OWNER',
        status: 'ACTIVE',
        user: { user_id: 'user_owner_1', name: 'John Doe', email: 'john@apex.com', picture: '' },
      },
      {
        id: 'bm_2',
        host_id: 'host_biz_1',
        user_id: 'user_admin_1',
        role: 'ADMIN',
        status: 'ACTIVE',
        user: { user_id: 'user_admin_1', name: 'Sarah Connor', email: 'sarah@apex.com', picture: '' },
      },
    ];

    prisma.hostProfile.findUnique = (async () => mockHostProfile) as any;
    prisma.businessMember.findMany = (async () => mockMembers) as any;

    try {
      const members = await BusinessTeamService.listMembers('host_biz_1', 'user_owner_1');
      expect(members.length).toBe(2);
      expect(members[0].user.name).toBe('John Doe');
      expect(members[1].role).toBe('ADMIN');
    } finally {
      prisma.hostProfile.findUnique = origFindUnique;
      prisma.businessMember.findMany = origMemberFindMany;
    }
  });

  it('[BIZ-003] addMember invites a new team member and prevents duplicates', async () => {
    const origFindUnique = prisma.hostProfile.findUnique;
    const origUserFindUnique = prisma.user.findUnique;
    const origMemberFindUnique = prisma.businessMember.findUnique;
    const origMemberCreate = prisma.businessMember.create;

    prisma.hostProfile.findUnique = (async () => mockHostProfile) as any;
    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.email === 'newstaff@apex.com') {
        return { user_id: 'user_staff_1', email: 'newstaff@apex.com', name: 'New Staff' };
      }
      return null;
    }) as any;

    let memberExists = false;
    prisma.businessMember.findUnique = (async () => (memberExists ? { id: 'bm_existing' } : null)) as any;
    prisma.businessMember.create = (async ({ data }: any) => ({
      id: 'bm_new_1',
      ...data,
      user: { user_id: data.user_id, name: 'New Staff', email: 'newstaff@apex.com', picture: '' },
    })) as any;

    try {
      // 1. Add valid member
      const newMember = await BusinessTeamService.addMember('host_biz_1', 'user_owner_1', {
        user_email: 'newstaff@apex.com',
        role: 'STAFF',
      });
      expect(newMember.role).toBe('STAFF');
      expect(newMember.user.email).toBe('newstaff@apex.com');

      // 2. Reject non-existing user
      await expect(
        BusinessTeamService.addMember('host_biz_1', 'user_owner_1', {
          user_email: 'unknown@example.com',
          role: 'MANAGER',
        })
      ).rejects.toThrow('User with specified email does not exist on MyGroupTrip');

      // 3. Reject duplicate member
      memberExists = true;
      await expect(
        BusinessTeamService.addMember('host_biz_1', 'user_owner_1', {
          user_email: 'newstaff@apex.com',
          role: 'STAFF',
        })
      ).rejects.toThrow('User is already a member of this business team');
    } finally {
      prisma.hostProfile.findUnique = origFindUnique;
      prisma.user.findUnique = origUserFindUnique;
      prisma.businessMember.findUnique = origMemberFindUnique;
      prisma.businessMember.create = origMemberCreate;
    }
  });

  it('[BIZ-004] updateMember and removeMember enforce owner protection rules', async () => {
    const origFindUnique = prisma.hostProfile.findUnique;
    const origMemberUpdate = prisma.businessMember.update;
    const origMemberDelete = prisma.businessMember.delete;

    prisma.hostProfile.findUnique = (async () => mockHostProfile) as any;
    prisma.businessMember.update = (async ({ data }: any) => ({
      id: 'bm_1',
      role: data.role,
      status: data.status,
      user: { user_id: 'user_admin_1', name: 'Sarah', email: 'sarah@apex.com' },
    })) as any;
    prisma.businessMember.delete = (async () => ({ id: 'bm_1' })) as any;

    try {
      // 1. Prevent demoting the primary business owner
      await expect(
        BusinessTeamService.updateMember('host_biz_1', 'user_owner_1', 'user_owner_1', { role: 'STAFF' })
      ).rejects.toThrow('Cannot demote the primary business owner');

      // 2. Successfully update staff/admin member
      const updated = await BusinessTeamService.updateMember('host_biz_1', 'user_owner_1', 'user_admin_1', {
        role: 'MANAGER',
      });
      expect(updated.role).toBe('MANAGER');

      // 3. Prevent removing the primary business owner
      await expect(
        BusinessTeamService.removeMember('host_biz_1', 'user_owner_1', 'user_owner_1')
      ).rejects.toThrow('Cannot remove the primary business owner');

      // 4. Successfully remove team member
      const removeRes = await BusinessTeamService.removeMember('host_biz_1', 'user_owner_1', 'user_admin_1');
      expect(removeRes.success).toBe(true);
    } finally {
      prisma.hostProfile.findUnique = origFindUnique;
      prisma.businessMember.update = origMemberUpdate;
      prisma.businessMember.delete = origMemberDelete;
    }
  });

  it('[BIZ-005] listMyMemberships returns active business memberships for workspace switcher', async () => {
    const origMemberFindMany = prisma.businessMember.findMany;

    const mockUserMemberships = [
      {
        id: 'bm_101',
        role: 'OWNER',
        status: 'ACTIVE',
        host: {
          host_id: 'host_biz_1',
          display_name: 'Apex Travel Co',
          legal_business_name: 'Apex Travel LLP',
          professional_type: 'TOUR_OPERATOR',
          status: 'approved',

          logo_url: 'https://example.com/logo.png',
          city: 'Manali',
          state: 'HP',
          country: 'India',
        },
      },
    ];

    prisma.businessMember.findMany = (async () => mockUserMemberships) as any;

    try {
      const memberships = await BusinessTeamService.listMyMemberships('user_owner_1');
      expect(memberships.length).toBe(1);
      expect(memberships[0].business.business_id).toBe('host_biz_1');
      expect(memberships[0].business.display_name).toBe('Apex Travel Co');
      expect(memberships[0].role).toBe('OWNER');
    } finally {
      prisma.businessMember.findMany = origMemberFindMany;
    }
  });
});
