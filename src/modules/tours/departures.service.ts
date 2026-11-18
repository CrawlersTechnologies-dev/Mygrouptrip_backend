import { notifyDepartureInventory } from './inventory-notifications.js';
import { protectedHoldIds, bookableHoldWhere, departureAvailability } from './seat-inventory.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { ToursService } from './tours.service.js';
import { BusinessTeamService } from '../business/business-team.service.js';
import { AgencyDashboardService } from '../agency/agency-dashboard.service.js';
import { hasFullAdminAccess, DEPARTURE_STATUSES, VALID_DEPARTURE_STATUSES, normalizeRole } from '../../utils/roles.js';
import { redisManager } from '../../utils/redisManager.js';

export interface CreateDepartureInput {
  start_date: string | Date;
  end_date: string | Date;
  price_paise: number | bigint | string; // in paise
  total_seats: number;
  status?: keyof typeof DEPARTURE_STATUSES | string;
}

export type UpdateDepartureInput = Partial<CreateDepartureInput>;

export class DeparturesService {
  /**
   * Create a new scheduled Departure for a Tour
   */
  static async createDeparture(
    tourId: string,
    businessId: string,
    data: CreateDepartureInput,
    userId: string
  ) {
    await ToursService.verifyTourOperator(businessId, userId, 'DEPARTURE_SCHEDULE');

    const tour = await prisma.tour.findFirst({
      where: { tour_id: tourId, host_id: businessId },
    });

    if (!tour) {
      throw httpError(404, 'Tour not found or does not belong to this business');
    }

    if (data.status && !VALID_DEPARTURE_STATUSES.has(normalizeRole(data.status))) {
      throw httpError(400, 'Invalid departure status. Please select a supported status.');
    }
    const startDate = new Date(data.start_date);
    const endDate = new Date(data.end_date);

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      throw httpError(400, 'Valid start_date and end_date are required');
    }

    if (endDate < startDate) {
      throw httpError(400, 'end_date cannot be earlier than start_date');
    }

    const totalSeats = Number(data.total_seats);
    if (!Number.isSafeInteger(totalSeats) || totalSeats < 1) {
      throw httpError(400, 'total_seats must be at least 1');
    }

    const pricePaise = BigInt(data.price_paise);
    if (pricePaise <= 0n) {
      throw httpError(400, 'price_paise must be greater than 0');
    }

    // A departure is identified by its tour + start date. end_date must NOT be
    // part of the lookup: matching on it lets a changed return date slip past
    // this check and insert a second row for the same departure.
    const startDay = new Date(
      Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate())
    );
    const endDay = new Date(
      Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate())
    );

    const departure = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT tour_id FROM tours WHERE tour_id = ${tourId} FOR UPDATE`;
      const existingSameStart = await tx.departure.findFirst({
        where: {
          tour_id: tourId,
          start_date: startDay,
        },
        orderBy: { created_at: 'asc' },
      });

      if (existingSameStart) {
        // Reuse the existing row so a re-save updates in place instead of duplicating.
        if (existingSameStart.booked_seats === 0) {
          await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${existingSameStart.departure_id} FOR UPDATE`;
          const current = await tx.departure.findUnique({ where: { departure_id: existingSameStart.departure_id } });
          if (!current || current.booked_seats > 0) throw httpError(409, 'This departure now has bookings. Please edit the departure instead.');
          const protectedIds = await protectedHoldIds(tx, current.departure_id);
          const held = await tx.seatHold.aggregate({ where: bookableHoldWhere(current.departure_id, protectedIds), _sum: { seats_count: true } });
          if ((held._sum.seats_count ?? 0) > 0) throw httpError(409, 'This departure has active seat holds. Please edit the departure instead.');
          return tx.departure.update({ where: { departure_id: current.departure_id }, data: {
            end_date: endDay, price_paise: pricePaise, total_seats: totalSeats,
            status: departureAvailability({ ...current, total_seats: totalSeats, status: current.status }, 0).status,
          } });
        }
        throw httpError(409, 'A departure already starts on this date for this tour and has bookings. Please choose a different date.');
      }

      return tx.departure.create({
        data: {
          tour_id: tourId,
          start_date: startDay,
          end_date: endDay,
          price_paise: pricePaise,
          total_seats: totalSeats,
          booked_seats: 0,
          status: departureAvailability({ status: data.status ? normalizeRole(data.status) : DEPARTURE_STATUSES.OPEN, total_seats: totalSeats, booked_seats: 0 }, 0).status,
        },
        include: {
          tour: {
            select: {
              tour_id: true,
              title: true,
              slug: true,
              start_city: true,
              destination_city: true,
            },
          },
        },
      });

    });
    await notifyDepartureInventory(departure.departure_id);
    // Invalidate dashboard summary cache & operator tours cache
    AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
    await redisManager.del(`cache:tours:operator:${businessId}`).catch(() => { });

    return {
      ...departure,
      price_paise: departure.price_paise.toString(),
      price_inr: Number(departure.price_paise) / 100,
    };
  }

  /**
   * Update departure pricing, capacity, or status
   */
  static async updateDeparture(
    departureId: string,
    businessId: string,
    data: UpdateDepartureInput,
    userId: string
  ) {
    await ToursService.verifyTourOperator(businessId, userId, 'DEPARTURE_SCHEDULE');

    return this.editDeparture(departureId, businessId, data);
  }

  private static async editDeparture(departureId: string, businessId: string, data: UpdateDepartureInput) {
    const updated = await prisma.$transaction(async tx => {
      // Share the tour lock with creation when moving a date, before locking a departure.
      if (data.start_date !== undefined) {
        const identity = await tx.departure.findUnique({ where: { departure_id: departureId }, select: { tour_id: true } });
        if (!identity) throw httpError(404, 'Departure not found.');
        await tx.$queryRaw`SELECT tour_id FROM tours WHERE tour_id = ${identity.tour_id} FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;
      const departure = await tx.departure.findUnique({
        where: { departure_id: departureId },
        include: { tour: true },
      });

      if (!departure || departure.tour.host_id !== businessId) {
        throw httpError(404, 'Departure not found or access denied');
      }

      // B19: cancelling a departure must not strand paid travellers. Every paid
      // booking has to be refunded (admin → Tour bookings → Refund) first.
      if (normalizeRole(data.status) === DEPARTURE_STATUSES.CANCELLED
        && normalizeRole(departure.status) !== DEPARTURE_STATUSES.CANCELLED) {
        const paidBookings = await tx.booking.count({
          where: {
            status: { in: ['CONFIRMED', 'CHECKED_IN'] },
            items: { some: { departure_id: departureId } },
          },
        });
        if (paidBookings > 0) {
          throw httpError(409, `This departure has ${paidBookings} paid booking(s). Refund them before cancelling the departure.`);
        }
      }

      if ([DEPARTURE_STATUSES.OPEN, DEPARTURE_STATUSES.GUARANTEED].includes(normalizeRole(data.status) as any)) {
        if ([DEPARTURE_STATUSES.CANCELLED, DEPARTURE_STATUSES.COMPLETED].includes(normalizeRole(departure.status) as any)) {
          throw httpError(400, 'Cannot reopen a cancelled or completed departure schedule.');
        }
        if (departure.start_date && new Date(departure.start_date).getTime() < Date.now()) {
          throw httpError(400, 'Cannot reopen a departure that has already departed.');
        }
      }
      const updateData: any = {};
      if (data.start_date !== undefined) {
        const s = new Date(data.start_date);
        if (isNaN(s.getTime())) throw httpError(400, 'Invalid start_date');
        updateData.start_date = s;
      }

      if (data.end_date !== undefined) {
        const e = new Date(data.end_date);
        if (isNaN(e.getTime())) throw httpError(400, 'Invalid end_date');
        updateData.end_date = e;
      }

      if (data.total_seats !== undefined) {
        const seats = Number(data.total_seats);
        if (!Number.isSafeInteger(seats) || seats < 1) throw httpError(400, 'total_seats must be at least 1');
        updateData.total_seats = seats;

      }

      if (data.price_paise !== undefined) {
        updateData.price_paise = BigInt(data.price_paise);
      }

      if (data.status !== undefined) {
        const normStatus = (data.status || '').trim().toUpperCase();
        if (!VALID_DEPARTURE_STATUSES.has(normStatus)) {
          throw httpError(400, `Invalid departure status '${data.status}'. Allowed: ${[...VALID_DEPARTURE_STATUSES].join(', ')}`);
        }
        updateData.status = normStatus;
        if (normStatus === DEPARTURE_STATUSES.COMPLETED && !departure.completed_at) updateData.completed_at = new Date();
      }

      // Moving a departure onto a start date already used by a sibling would
      // create the same duplicate rows the create path used to allow.
      if (updateData.start_date) {
        const targetStart = new Date(
          Date.UTC(
            updateData.start_date.getUTCFullYear(),
            updateData.start_date.getUTCMonth(),
            updateData.start_date.getUTCDate()
          )
        );
        const clash = await tx.departure.findFirst({
          where: {
            tour_id: departure.tour_id,
            start_date: targetStart,
            departure_id: { not: departureId },
          },
        });
        if (clash) {
          throw httpError(409, 'Another departure for this tour already starts on that date. Please choose a different date.');
        }
        updateData.start_date = targetStart;
      }

      if (updateData.end_date) {
        updateData.end_date = new Date(
          Date.UTC(
            updateData.end_date.getUTCFullYear(),
            updateData.end_date.getUTCMonth(),
            updateData.end_date.getUTCDate()
          )
        );
        if (updateData.end_date < (updateData.start_date ?? departure.start_date)) {
          throw httpError(400, 'end_date cannot be earlier than start_date');
        }
      }

      if ((updateData.end_date ?? departure.end_date) < (updateData.start_date ?? departure.start_date)) {
        throw httpError(400, 'end_date cannot be earlier than start_date');
      }
      const protectedIds = await protectedHoldIds(tx, departureId);
      const holds = await tx.seatHold.aggregate({ where: bookableHoldWhere(departureId, protectedIds), _sum: { seats_count: true } });
      const held = holds._sum.seats_count ?? 0;
      const capacity = updateData.total_seats ?? departure.total_seats;
      if (data.total_seats !== undefined && capacity < departure.booked_seats + held) {
        throw httpError(409, `Capacity cannot be below ${departure.booked_seats + held} confirmed and held seats. Release holds or choose a higher capacity.`);
      }
      updateData.status = departureAvailability({ ...departure, ...updateData }, held).status;
      const updated = await tx.departure.update({
        where: { departure_id: departureId },
        data: updateData,
      });

      return { ...updated, ...departureAvailability(updated, held) };
    });
    await notifyDepartureInventory(departureId);

    return {
      ...updated,
      price_paise: updated.price_paise.toString(),
      price_inr: Number(updated.price_paise) / 100,
    };
  }

  /**
   * Delete an unbooked departure batch
   */
  static async deleteDeparture(
    departureId: string,
    businessId: string,
    userId: string
  ) {
    await ToursService.verifyTourOperator(businessId, userId, 'DEPARTURE_SCHEDULE');

    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;
      const departure = await tx.departure.findUnique({
        where: { departure_id: departureId },
        include: {
          tour: { select: { host_id: true } },
          booking_items: { select: { booking_item_id: true } },
          seat_holds: { select: { hold_id: true, expires_at: true } },
        },
    });

    if (!departure || departure.tour.host_id !== businessId) {
      throw httpError(404, 'Departure not found or access denied');
    }

    if (departure.booked_seats > 0 || departure.booking_items.length > 0) {
      throw httpError(400, 'Cannot delete a departure batch with existing bookings. You can close booking status instead.');
    }

    const now = new Date();
    const protectedIds = await protectedHoldIds(tx, departureId);
    const hasActiveHolds = departure.seat_holds.some((h: any) => h.expires_at > now || protectedIds.includes(h.hold_id));
    if (hasActiveHolds) {
      throw httpError(400, 'Cannot delete a departure batch while travelers have active seat holds. Please wait for holds to expire.');
    }

    await tx.departure.delete({
      where: { departure_id: departureId },
    });

    });
    AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
    await redisManager.del(`cache:tours:operator:${businessId}`).catch(() => { });

    return { success: true, message: 'Departure batch deleted successfully' };
  }

  /**
   * Universal update status method for both Tour departures and legacy trip departures
   */
  static async updateStatus(
    departureId: string,
    status: string,
    userId: string,
    source: 'departure' | 'trip' = 'departure'
  ) {
    if (!userId) {
      throw httpError(401, 'Authentication required');
    }

    const normStatus = (status || '').trim().toUpperCase();
    if (!VALID_DEPARTURE_STATUSES.has(normStatus)) {
      throw httpError(400, `Invalid departure status '${status}'. Allowed: ${[...VALID_DEPARTURE_STATUSES].join(', ')}`);
    }

    // 1. Primary: Tour Departure in Departure table
    const departure = await prisma.departure.findUnique({
      where: { departure_id: departureId },
      include: { tour: true },
    });

    if (departure) {
      await ToursService.verifyTourOperator(departure.tour.host_id, userId, 'DEPARTURE_STATUS');

      // DEP-003 & DEP-006: Guard against invalid reopening
      if (normStatus === 'OPEN' || normStatus === 'GUARANTEED') {
        const startTime = departure.start_date ? new Date(departure.start_date).getTime() : NaN;
        if (Number.isFinite(startTime) && startTime < Date.now()) {
          throw httpError(400, 'Cannot reopen a departure that has already departed');
        }
        const currentStatus = (departure.status || '').trim().toUpperCase();
        if (currentStatus === 'CANCELLED') {
          throw httpError(400, 'Cannot reopen a cancelled departure schedule');
        }
        if (currentStatus === 'COMPLETED') {
          throw httpError(400, 'Cannot reopen a completed departure schedule');
        }
        const totalSeats = Number(departure.total_seats || 0);
        const bookedSeats = Number(departure.booked_seats || 0);
        if (totalSeats > 0 && bookedSeats >= totalSeats) {
          throw httpError(400, 'Cannot reopen departure: total seat capacity is full (Sold Out)');
        }
      }

      const updated = await this.editDeparture(departureId, departure.tour.host_id, { status: normStatus });

      return {
        ...updated,
        departure_id: updated.departure_id,
        status: updated.status,
        price_paise: updated.price_paise.toString(),
        price_inr: Number(updated.price_paise) / 100,
        message: `Departure status updated to ${updated.status}`,
      };
    }

    // 2. Secondary: Legacy Trip or Agency Departure
    // DEP-009: only resolve against the trip table when the caller explicitly
    // declares the legacy namespace, or the id carries a legacy marker. This
    // stops a canonical (cuid) tour departure id from being mutated in the
    // trip namespace when it happens to collide with a trip_id.
    const hasLegacyMarker = /^(dep_trip_|dep_)/.test(departureId);
    if (source !== 'trip' && !hasLegacyMarker) {
      throw httpError(404, `Departure not found: ${departureId}`);
    }

    const cleanTripId = departureId.replace(/^dep_trip_/, '').replace(/^dep_/, '');
    const trip = await prisma.trip.findFirst({
      where: {
        trip_id: { in: [cleanTripId, `trip_${cleanTripId}`, departureId] },
      },
    });

    if (trip) {
      const isLeader = trip.leader_id === userId;
      let isAuthorized = isLeader;

      if (!isAuthorized && trip.host_profile_id) {
        try {
          await BusinessTeamService.verifyBusinessOperator(trip.host_profile_id, userId);
          isAuthorized = true;
        } catch {
          // Fall through to platform admin check
        }
      }

      if (!isAuthorized) {
        const user = await prisma.user.findUnique({
          where: { user_id: userId },
          select: { role: true, admin_role: true, admin_role_id: true },
        }).catch(() => null);
        if (hasFullAdminAccess(user)) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        throw httpError(403, 'Unauthorized: Only trip leader or authorized agency operator may update departure status');
      }

      const updateTripData: any = {};
      if (normStatus === 'SOLD_OUT' || normStatus === 'CLOSED') {
        updateTripData.joining_open = false;
      } else if (normStatus === 'OPEN') {
        updateTripData.joining_open = true;
        updateTripData.status = 'PLANNING';
      } else if (normStatus === 'COMPLETED') {
        updateTripData.status = 'COMPLETED';
        updateTripData.joining_open = false;
      }

      await prisma.trip.update({
        where: { trip_id: trip.trip_id },
        data: updateTripData,
      });

      if (trip.host_profile_id) {
        AgencyDashboardService.invalidateDashboardCache(trip.host_profile_id).catch(() => { });
      }

      return {
        departure_id: departureId,
        status: normStatus,
        joining_open: updateTripData.joining_open ?? (normStatus === 'OPEN'),
        message: 'Departure status updated successfully',
      };
    }

    throw httpError(404, `Departure not found: ${departureId}`);
  }

  /**
   * Get departure details with real-time seat availability
   */
  static async getDeparture(departureId: string) {
    return prisma.$transaction(async tx => {
      const departure = await tx.departure.findUnique({
        where: { departure_id: departureId },
        include: {
          tour: {
            include: {
              host: {
                select: {
                  host_id: true,
                  display_name: true,
                  logo_url: true,
                },
              },
            },
          },
        },
      });

      if (!departure) {
        throw httpError(404, 'Departure not found');
      }

      // Compute active holds
      const now = new Date();
      const protectedIds = await protectedHoldIds(tx, departureId);
      const activeHolds = await tx.seatHold.aggregate({
        where: {
          ...bookableHoldWhere(departureId, protectedIds, now),
        },
        _sum: {
          seats_count: true,
        },
      });

      const heldSeats = activeHolds._sum.seats_count || 0;
      const availableSeats = Math.max(0, departure.total_seats - departure.booked_seats - heldSeats);

      // DEP-015: this route is intentionally unauthenticated for marketplace
      // availability, so return an explicit public subset instead of spreading
      // the row and the full tour record (which leaked tour internals).
      // Seat counts stay: they are the availability figures this endpoint exists for.
      return {
        departure_id: departure.departure_id,
        tour_id: departure.tour_id,
        start_date: departure.start_date,
        end_date: departure.end_date,
        total_seats: departure.total_seats,
        booked_seats: departure.booked_seats,
        ...departureAvailability(departure, heldSeats),
        price_paise: departure.price_paise.toString(),
        price_inr: Number(departure.price_paise) / 100,
        held_seats: heldSeats,
        available_seats: availableSeats,
        host: departure.tour.host,
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  /**
   * List all departures for a tour
   */
  static async listTourDepartures(tourId: string) {
    return prisma.$transaction(async tx => {
      const departures = await tx.departure.findMany({
        where: { tour_id: tourId },
        orderBy: { start_date: 'asc' },
      });

      const now = new Date();
      const depIds = departures.map((d) => d.departure_id);
      const protectedIds = await protectedHoldIds(tx, depIds);

      const activeHolds = depIds.length > 0
        ? await tx.seatHold.groupBy({
          by: ['departure_id'],
          where: {
            departure_id: { in: depIds },
            OR: [{ expires_at: { gt: now } }, { hold_id: { in: protectedIds } }],
          },
          _sum: { seats_count: true },
        })
        : [];

      const holdsMap = new Map<string, number>(
        activeHolds.map((h) => [h.departure_id, h._sum.seats_count || 0])
      );

      return departures.map((dep) => {
        const heldSeats = holdsMap.get(dep.departure_id) || 0;
        const availableSeats = Math.max(0, dep.total_seats - dep.booked_seats - heldSeats);

        return {
          ...dep,
          ...departureAvailability(dep, heldSeats),
          price_paise: dep.price_paise.toString(),
          price_inr: Number(dep.price_paise) / 100,
          held_seats: heldSeats,
          available_seats: availableSeats,
        };
      });
    }, { isolationLevel: 'RepeatableRead' });
  }
}
