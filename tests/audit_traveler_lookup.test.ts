import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';

describe('Traveler Lookup PII Restriction & Host Scoping (Step 5)', () => {
  const hostUserA = 'usr_agency_leader_a';
  const staffUserA = 'usr_agency_staff_a';
  const strangerUserB = 'usr_stranger_b';
  const adminUser = 'usr_platform_admin';
  const agencyHostA = 'host_agency_profile_a';

  const sampleAgencyA = {
    host_id: agencyHostA,
    user_id: hostUserA,
    display_name: 'Apex Himalayas',
    professional_type: 'TOUR_OPERATOR',
    status: 'approved',
  };

  const existingCustomer = {
    user_id: 'usr_customer_1',
    name: 'Alice Traveler',
    email: 'alice@adventure.com',
    phone: '+91 9876543210',
    picture: 'https://example.com/alice.jpg',
  };

  const globalStranger = {
    user_id: 'usr_stranger_global_2',
    name: 'Bob External',
    email: 'bob@otherworld.com',
    phone: '+91 9123456780',
    picture: 'https://example.com/bob.jpg',
  };

  beforeEach(() => {
    vi.restoreAllMocks();

    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async (args: any) => {
      if (args.where?.user_id === hostUserA) {
        return sampleAgencyA as any;
      }
      return null;
    });

    vi.spyOn(prisma.businessMember, 'findFirst').mockImplementation(async (args: any) => {
      if (args.where?.user_id === staffUserA && args.where?.status === 'ACTIVE') {
        return {
          host: sampleAgencyA,
        } as any;
      }
      return null;
    });

    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async (args: any) => {
      if (args.where?.user_id === adminUser) {
        return { user_id: adminUser, role: 'admin' } as any;
      }
      return { user_id: args.where?.user_id, role: 'user' } as any;
    });

    // Mock trips & orders for existing customer linkage
    vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([
      { trip_id: 'trip_apex_1' } as any,
    ]);
    vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([
      { user_id: existingCustomer.user_id } as any,
    ]);
    vi.spyOn(prisma.tripMember, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.tourTicket, 'findMany').mockResolvedValue([]);

    vi.spyOn(prisma.user, 'findMany').mockImplementation(async (args: any) => {
      const { where } = args;
      const results: any[] = [];

      // Check customer condition
      const custCond = where.OR?.find((cond: any) => cond.user_id?.in);
      if (custCond) {
        const subOr = custCond.OR || [];
        const matchesCustomer = subOr.some((c: any) => {
          if (c.name?.contains && existingCustomer.name.toLowerCase().includes(c.name.contains.toLowerCase())) return true;
          if (c.email?.contains && existingCustomer.email.toLowerCase().includes(c.email.contains.toLowerCase())) return true;
          if (c.phone?.contains && existingCustomer.phone.includes(c.phone.contains)) return true;
          return false;
        });
        if (matchesCustomer) {
          results.push(existingCustomer);
        }
      }

      // Check exact match condition for non-customer
      const exactCond = where.OR?.find((cond: any) => !cond.user_id?.in && cond.OR);
      if (exactCond) {
        const exactOr = exactCond.OR || [];
        const matchesStranger = exactOr.some((c: any) => {
          if (c.phone?.contains && globalStranger.phone.includes(c.phone.contains)) return true;
          if (c.email?.equals && globalStranger.email.toLowerCase() === c.email.equals.toLowerCase()) return true;
          return false;
        });
        if (matchesStranger) {
          results.push(globalStranger);
        }
      }

      return results as any;
    });
  });

  it('rejects unauthenticated request with 401 when hostUserId is missing', async () => {
    await expect(
      AgencyBookingService.lookupTraveler('Alice', '')
    ).rejects.toThrowError(/Authentication required/);
  });

  it('rejects non-host stranger user with 403', async () => {
    await expect(
      AgencyBookingService.lookupTraveler('Alice', strangerUserB)
    ).rejects.toThrowError(/Only verified hosts or agency operators can access traveler lookup/);
  });

  it('allows verified host to search their existing customer with unmasked PII', async () => {
    const res = await AgencyBookingService.lookupTraveler('Alice', hostUserA);
    expect(res.travelers).toHaveLength(1);
    expect(res.travelers[0].name).toBe('Alice Traveler');
    expect(res.travelers[0].email).toBe('alice@adventure.com');
    expect(res.travelers[0].phone).toBe('+91 9876543210');
    expect(res.travelers[0].is_existing_customer).toBe(true);
  });

  it('allows agency staff member to search existing customers', async () => {
    const res = await AgencyBookingService.lookupTraveler('Alice', staffUserA);
    expect(res.travelers).toHaveLength(1);
    expect(res.travelers[0].name).toBe('Alice Traveler');
    expect(res.travelers[0].is_existing_customer).toBe(true);
  });

  it('prevents harvesting: random substring query does not return unlinked global users', async () => {
    const res = await AgencyBookingService.lookupTraveler('Bob', hostUserA);
    expect(res.travelers).toHaveLength(0);
  });

  it('masks PII when host looks up unlinked traveler by exact 10-digit phone number', async () => {
    const res = await AgencyBookingService.lookupTraveler('9123456780', hostUserA);
    expect(res.travelers).toHaveLength(1);
    expect(res.travelers[0].name).toBe('Bob External');
    expect(res.travelers[0].phone).toContain('••••');
    expect(res.travelers[0].email).toContain('*****');
    expect(res.travelers[0].is_existing_customer).toBe(false);
  });

  it('masks PII when host looks up unlinked traveler by exact email', async () => {
    const res = await AgencyBookingService.lookupTraveler('bob@otherworld.com', hostUserA);
    expect(res.travelers).toHaveLength(1);
    expect(res.travelers[0].name).toBe('Bob External');
    expect(res.travelers[0].email).toContain('*****');
    expect(res.travelers[0].phone).toContain('••••');
    expect(res.travelers[0].is_existing_customer).toBe(false);
  });
});
