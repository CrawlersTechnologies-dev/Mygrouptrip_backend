import { EventsRepository } from './events.repository.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';
import { redisManager } from '../../utils/redisManager.js';
import { PlatformSettingsService } from '../admin/platformSettings.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { env } from '../../config/env.js';
import { hasFullAdminAccess, normalizeRole, BOOKING_STATUSES, PAYMENT_STATUSES } from '../../utils/roles.js';
import { isConfigured, uploadBytes, getUrl, generateStorageKey, extractR2Key, deleteObjects } from '../../utils/storage.js';
import { sanitizeImageUpload } from '../../utils/media.js';

/**
 * Event media (cover / banner) must live in Cloudflare object storage, never
 * as inline base64 data URLs inside Postgres. Data URLs are decoded,
 * content-sniffed + re-encoded to a bounded WebP, then uploaded to R2.
 * Non-data URLs (existing R2/HTTP URLs) pass through unchanged.
 */
async function uploadEventImage(ownerId: string, value: string): Promise<string> {
  if (typeof value !== 'string' || !value.startsWith('data:')) return value;
  const matches = value.match(/^data:([^;]+);base64,(.+)$/);
  if (!matches || matches.length !== 3) {
    throw httpError(400, 'Only base64-encoded image payloads are accepted for event media');
  }
  const raw = Buffer.from(matches[2], 'base64');
  const { buffer, contentType, ext } = await sanitizeImageUpload(raw);
  const key = generateStorageKey('events', ownerId, ext);

  if (isConfigured()) {
    try {
      await uploadBytes(key, buffer, contentType);
      return await getUrl(key);
    } catch (err) {
      throw httpError(502, 'Failed to upload event media. Please try again.');
    }
  }

  // No object storage configured (dev only): persist a sanitized data URL.
  return `data:${contentType};base64,${buffer.toString('base64')}`;
}

export class EventsService {
  static async getEventDetails(eventId: string, userId?: string, skipCache = false) {
    if (!skipCache && redisManager.available && redisManager.client) {
      const cacheKey = `cache:events:detail:v2:${eventId}:${userId || 'anon'}`;
      try {
        const cached = await redisManager.client.get(cacheKey);
        if (cached) return JSON.parse(cached);
      } catch { /* best-effort: tolerate failure */ }
    }

    const data = await EventsRepository.findById(eventId);
    if (!data) {
      if (redisManager.available && redisManager.client) {
        const cacheKey = `cache:events:detail:v2:${eventId}:${userId || 'anon'}`;
        await redisManager.client.del(cacheKey).catch(() => { });
      }
      return null;
    }

    // Visibility filter: draft / private / unlisted events must not leak to
    // non-host viewers (owners and admins still see their own events).
    const isHost = Boolean(userId && data.host_id === userId);
    if (!isHost && !(await this.isEventVisibleToUser(data, userId))) {
      if (redisManager.available && redisManager.client) {
        const cacheKey = `cache:events:detail:v2:${eventId}:${userId || 'anon'}`;
        await redisManager.client.del(cacheKey).catch(() => { });
      }
      return null;
    }

    let userBooking: any = null;
    if (userId) {
      const userBookings = await prisma.eventBooking.findMany({
        where: {
          event_id: eventId,
          user_id: userId,
          status: { in: ['confirmed', 'checked_in', 'pending', 'created'] },
        },
        include: { ticket_type: true },
        orderBy: { created_at: 'desc' },
      });

      if (userBookings.length > 0) {
        const confirmedBookings = userBookings.filter(b => [BOOKING_STATUSES.CONFIRMED, BOOKING_STATUSES.CHECKED_IN].includes(normalizeRole(b.status) as any));
        const primary = confirmedBookings[0];
        const totalUserTickets = confirmedBookings.reduce((sum, b) => sum + (b.ticket_count || 1), 0);

        if (primary) userBooking = {
          booking_id: primary.booking_id,
          ticket_name: primary.ticket_type?.name || 'Entry Pass',
          ticket_count: totalUserTickets,
          status: primary.status,
          qr_code_hash: primary.qr_code_hash,
        };
      } else {
        const legacyOrders = await prisma.paymentOrder.findMany({
          where: {
            event_id: eventId,
            user_id: userId,
            status: { equals: PAYMENT_STATUSES.PAID, mode: 'insensitive' },
            reservation_status: { equals: BOOKING_STATUSES.CONFIRMED, mode: 'insensitive' },
          },
          orderBy: { created_at: 'desc' },
        });

        if (legacyOrders.length > 0) {
          const primaryLegacy = legacyOrders[0];
          const totalLegacyTickets = legacyOrders.reduce((sum, o) => sum + (o.ticket_count || 1), 0);
          const t = await prisma.eventTicketType.findUnique({
            where: { ticket_type_id: primaryLegacy.ticket_type_id },
          });

          userBooking = {
            booking_id: `bk_legacy_${primaryLegacy.order_id}`,
            ticket_name: t?.name || 'Standard Pass',
            ticket_count: totalLegacyTickets,
            status: primaryLegacy.status === 'paid' ? 'confirmed' : primaryLegacy.status,
            qr_code_hash: `pass_legacy_${primaryLegacy.order_id}`,
          };
        }
      }
    }

    // Aggregate sum of ticket_count for confirmed bookings per ticket type
    const ticketBookings = await prisma.eventBooking.groupBy({
      by: ['ticket_type_id'],
      where: {
        event_id: eventId,
        status: { in: ['confirmed', 'checked_in'] },
      },
      _sum: {
        ticket_count: true,
      },
    });

    const ticketSoldMap = new Map<string, number>();
    let totalBookedCount = 0;
    for (const group of ticketBookings) {
      const sold = group._sum.ticket_count || 0;
      ticketSoldMap.set(group.ticket_type_id, sold);
      totalBookedCount += sold;
    }

    const updatedTicketTypes = data.ticket_types.map((t) => {
      const actualSold = ticketSoldMap.get(t.ticket_type_id) ?? t.quantity_sold ?? 0;
      return {
        ...t,
        quantity_sold: actualSold,
        booked_count: actualSold,
      };
    });

    const ticketCapacitySum = updatedTicketTypes.length > 0
      ? updatedTicketTypes.reduce((acc, t) => acc + (t.quantity || 0), 0)
      : data.max_participants;
    const effectiveCapacity = ticketCapacitySum || data.max_participants || 10;

    const result = {
      ...data,
      max_participants: effectiveCapacity,
      total_capacity: effectiveCapacity,
      ticket_types: updatedTicketTypes,
      booking_count: totalBookedCount,
      seats_remaining: Math.max(0, effectiveCapacity - totalBookedCount),
      is_booked: !!userBooking,
      my_booking: userBooking,
    };

    if (redisManager.available && redisManager.client) {
      const cacheKey = `cache:events:detail:v2:${eventId}:${userId || 'anon'}`;
      try {
        await redisManager.client.set(cacheKey, JSON.stringify(result), 'EX', 300);
      } catch { /* best-effort: tolerate failure */ }
    }

    return result;
  }

  /**
   * An event is only visible to the public when published (or past) and public.
   * Draft / REVIEW / private events are shown to the host (handled by caller)
   * and admins only.
   */
  private static async isEventVisibleToUser(event: any, userId?: string): Promise<boolean> {
    const status = normalizeRole(event.status);
    const visibility = normalizeRole(event.visibility);
    if (['PUBLISHED', 'LIVE', 'COMPLETED'].includes(status) && visibility === 'PUBLIC') return true;
    if (!userId) return false;

    const viewer = await prisma.user.findUnique({
      where: { user_id: userId },
      select: { role: true, admin_role: true, admin_role_id: true },
    });
    return hasFullAdminAccess(viewer);
  }

  static async exploreEvents(params: any) {
    if (redisManager.available && redisManager.client) {
      const cacheKey = `cache:events:explore:${JSON.stringify(params)}`;
      try {
        const cached = await redisManager.client.get(cacheKey);
        if (cached) return JSON.parse(cached);
      } catch { /* best-effort: tolerate failure */ }
    }

    const data = await EventsRepository.findManyPublished(params);

    if (data && redisManager.available && redisManager.client) {
      const cacheKey = `cache:events:explore:${JSON.stringify(params)}`;
      try {
        await redisManager.client.set(cacheKey, JSON.stringify(data), 'EX', 300);
      } catch { /* best-effort: tolerate failure */ }
    }

    return data;
  }

  static async createNewEvent(body: any, hostUser: any) {
    const title = (body.title || '').trim();
    if (!title) throw httpError(400, 'Title is required');

    const event_id = `evt_${Date.now()}`;
    const pricingType = (body.pricing_type || (body.event_type === 'paid' ? 'PAID' : 'FREE')).toUpperCase();
    const targetStatus = body.status === 'published' ? 'published' : 'draft';

    let totalCapacity = 0;
    if (Array.isArray(body.ticket_types) && body.ticket_types.length > 0) {
      totalCapacity = body.ticket_types.reduce(
        (sum: number, tt: any) => sum + parseInt(tt.quantity || tt.capacity || '0', 10),
        0
      );
    }

    if (pricingType === 'PAID') {
      if (!Array.isArray(body.ticket_types) || body.ticket_types.length === 0) {
        throw httpError(400, 'At least one ticket pass option is required for paid events.');
      }
      for (const tt of body.ticket_types) {
        if (!tt.name || !tt.name.trim()) {
          throw httpError(400, 'Ticket pass name is required for all ticket options.');
        }
        const p = parseFloat(tt.price || '0');
        if (isNaN(p) || p <= 0) {
          throw httpError(400, `Ticket price must be greater than ₹0 for pass '${tt.name}'.`);
        }
        const q = parseInt(tt.quantity || tt.capacity || '0', 10);
        if (isNaN(q) || q <= 0) {
          throw httpError(400, `Ticket quantity must be greater than 0 for pass '${tt.name}'.`);
        }
      }
    } else {
      const q = totalCapacity > 0 ? totalCapacity : (body.max_participants ? parseInt(body.max_participants, 10) : 0);
      if (q <= 0) {
        throw httpError(400, 'Total free ticket capacity must be greater than 0.');
      }
    }

    const calculatedMaxParticipants =
      totalCapacity > 0
        ? totalCapacity
        : body.max_participants
          ? parseInt(body.max_participants, 10)
          : 100;

    const coverThumbValue = body.cover_thumbnail || body.banner_url || '';
    const bannerValue = body.banner_url || body.cover_thumbnail || '';
    const processedCover = coverThumbValue
      ? await uploadEventImage(hostUser.user_id, coverThumbValue)
      : '';
    const processedBanner = coverThumbValue === bannerValue
      ? processedCover
      : (bannerValue ? await uploadEventImage(hostUser.user_id, bannerValue) : '');

    const event = await prisma.communityEvent.create({
      data: {
        event_id,
        host_id: hostUser.user_id,
        title,
        subtitle: body.subtitle || '',
        description: body.description || '',
        category: body.category || 'Meetup',
        event_type: body.event_type || (pricingType === 'PAID' ? 'paid' : 'free'),
        pricing_type: pricingType,
        publish_payment_status: 'NOT_REQUIRED',
        cover_thumbnail: processedCover,
        banner_url: processedBanner,
        start_date: body.start_date || new Date().toISOString().split('T')[0],
        start_time: body.start_time || '09:00',
        venue_name: body.venue_name || '',
        city: body.city || '',
        state: body.state || '',
        country: body.country || 'India',
        max_participants: calculatedMaxParticipants,
        status: targetStatus,
      },
    });

    // Create ticket types if provided, else create default
    if (Array.isArray(body.ticket_types) && body.ticket_types.length > 0) {
      let index = 0;
      for (const tt of body.ticket_types) {
        await prisma.eventTicketType.create({
          data: {
            ticket_type_id: `tt_${Date.now()}_${index++}`,
            event_id: event.event_id,
            name: tt.name || 'General Admission',
            description: tt.description || '',
            price: parseFloat(tt.price || '0'),
            quantity: parseInt(tt.quantity || tt.capacity || '100', 10),
          },
        });
      }
    } else {
      await prisma.eventTicketType.create({
        data: {
          ticket_type_id: `tt_${Date.now()}`,
          event_id: event.event_id,
          name: pricingType === 'PAID' ? 'General Admission' : 'Free Pass',
          price: pricingType === 'PAID' ? parseFloat(body.price || '100') : 0,
          quantity: calculatedMaxParticipants,
        },
      });
    }

    await this.broadcastEventUpdate(event.event_id);
    await this.evictExploreCache().catch(() => { });
    return event;
  }

  static async updateEvent(eventId: string, body: any, user: any) {
    const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
    if (!event) throw httpError(404, 'Event not found');
    if (event.host_id !== user.user_id && user.role !== 'admin') {
      throw httpError(403, 'Unauthorized to update this event');
    }

    const existingTicketTypes = await prisma.eventTicketType.findMany({
      where: { event_id: eventId },
    });

    const aggregateBooked = await prisma.eventBooking.aggregate({
      where: { event_id: eventId, status: { in: ['confirmed', 'checked_in'] } },
      _sum: { ticket_count: true },
    });
    const totalBookedCount = aggregateBooked._sum?.ticket_count || 0;

    const pricingType = body.pricing_type ? body.pricing_type.toUpperCase() : event.pricing_type;

    let calculatedMaxParticipants = body.max_participants ? parseInt(body.max_participants, 10) : (event.max_participants ?? 100);
    if (Array.isArray(body.ticket_types) && body.ticket_types.length > 0) {
      const ticketSum = body.ticket_types.reduce((acc: number, tt: any) => acc + parseInt(tt.capacity || tt.quantity || '0', 10), 0);
      if (ticketSum > 0) calculatedMaxParticipants = ticketSum;
    }

    if ((calculatedMaxParticipants ?? 0) < totalBookedCount) {
      throw httpError(400, `Cannot reduce total tickets below already booked tickets (${totalBookedCount}).`);
    }

    // Ticket Type Capacity Validation: Never allow new_quantity < quantity_sold
    if (Array.isArray(body.ticket_types) && body.ticket_types.length > 0) {
      if (existingTicketTypes.length === 1 && body.ticket_types.length === 1) {
        const existingPass = existingTicketTypes[0];
        const newPass = body.ticket_types[0];
        const newQty = parseInt(newPass.quantity || newPass.capacity || '100', 10);
        if (newQty < existingPass.quantity_sold) {
          throw httpError(400, `Cannot reduce total tickets below already booked tickets (${existingPass.quantity_sold}).`);
        }
      } else {
        for (const tt of body.ticket_types) {
          const newQty = parseInt(tt.quantity || tt.capacity || '100', 10);
          const matched = existingTicketTypes.find(
            (e) => e.ticket_type_id === tt.ticket_type_id || e.name.toLowerCase() === (tt.name || '').toLowerCase()
          );
          if (matched && newQty < matched.quantity_sold) {
            throw httpError(400, `Cannot reduce total tickets below already booked tickets (${matched.quantity_sold}).`);
          }
        }
      }
    } else if (body.max_participants || body.total_free_tickets) {
      const newQty = parseInt(body.max_participants || body.total_free_tickets, 10);
      for (const existingPass of existingTicketTypes) {
        if (newQty < existingPass.quantity_sold) {
          throw httpError(400, `Cannot reduce total tickets below already booked tickets (${existingPass.quantity_sold}).`);
        }
      }
    }

    let allowBooking = event.allow_booking;
    if (body.allow_booking !== undefined) {
      if (typeof body.allow_booking === 'boolean') {
        allowBooking = body.allow_booking;
      } else if (typeof body.allow_booking === 'string') {
        allowBooking = body.allow_booking.toLowerCase() === 'true' || body.allow_booking === '1';
      }
    }

    let targetStatus = body.status !== undefined ? body.status : event.status;
    if (allowBooking === false) {
      targetStatus = 'booking_closed';
    } else if (allowBooking === true && targetStatus === 'booking_closed') {
      targetStatus = 'published';
    }

    const coverThumbValue = body.cover_thumbnail !== undefined
      ? (typeof body.cover_thumbnail === 'string' ? body.cover_thumbnail : event.cover_thumbnail)
      : event.cover_thumbnail;
    const bannerValue = body.banner_url !== undefined
      ? (typeof body.banner_url === 'string' ? body.banner_url : event.banner_url)
      : event.banner_url;
    const processedCover = coverThumbValue ? await uploadEventImage(event.host_id, coverThumbValue) : '';
    const processedBanner = bannerValue ? await uploadEventImage(event.host_id, bannerValue) : '';

    const updated = await prisma.communityEvent.update({
      where: { event_id: eventId },
      data: {
        title: body.title !== undefined ? body.title : event.title,
        subtitle: body.subtitle !== undefined ? body.subtitle : event.subtitle,
        description: body.description !== undefined ? body.description : event.description,
        category: body.category !== undefined ? body.category : event.category,
        event_type: body.event_type !== undefined ? body.event_type : event.event_type,
        pricing_type: pricingType,
        max_participants: calculatedMaxParticipants,
        allow_booking: allowBooking,
        venue_name: body.venue_name !== undefined ? body.venue_name : event.venue_name,
        city: body.city !== undefined ? body.city : event.city,
        state: body.state !== undefined ? body.state : event.state,
        cover_thumbnail: processedCover,
        banner_url: processedBanner,
        status: targetStatus,
      },
    });

    // Update ticket types if provided
    if (Array.isArray(body.ticket_types) && body.ticket_types.length > 0) {
      if (existingTicketTypes.length === 1 && body.ticket_types.length === 1) {
        const existingPass = existingTicketTypes[0];
        const newPass = body.ticket_types[0];
        const newQty = parseInt(newPass.quantity || newPass.capacity || '100', 10);
        await prisma.eventTicketType.update({
          where: { ticket_type_id: existingPass.ticket_type_id },
          data: {
            name: newPass.name || existingPass.name,
            description: newPass.description !== undefined ? newPass.description : existingPass.description,
            price: newPass.price !== undefined ? parseFloat(newPass.price) : existingPass.price,
            quantity: newQty,
          },
        });
      } else {
        await prisma.eventTicketType.deleteMany({
          where: { event_id: eventId, quantity_sold: 0 },
        });

        let index = 0;
        for (const tt of body.ticket_types) {
          const qty = parseInt(tt.quantity || tt.capacity || '100', 10);
          await prisma.eventTicketType.create({
            data: {
              ticket_type_id: `tt_${Date.now()}_${index++}`,
              event_id: eventId,
              name: tt.name || 'General Admission',
              description: tt.description || '',
              price: parseFloat(tt.price || '0'),
              quantity: qty,
            },
          }).catch(() => { });
        }
      }
    } else if (body.max_participants || body.total_free_tickets) {
      const newQty = parseInt(body.max_participants || body.total_free_tickets, 10);
      await prisma.eventTicketType.updateMany({
        where: { event_id: eventId },
        data: { quantity: newQty },
      }).catch(() => { });
    }

    await this.broadcastEventUpdate(eventId);
    await this.evictEventCache(eventId).catch(() => { });

    return updated;
  }

  static async createPublishOrder(eventId: string, hostUser: any) {
    const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
    if (!event) throw httpError(404, 'Event not found');
    if (event.host_id !== hostUser.user_id && hostUser.role !== 'admin') {
      throw httpError(403, 'Unauthorized to publish this event');
    }

    // If event has ALREADY been published or publishing payment completed, NO payment is required!
    if (event.publish_payment_status === 'COMPLETED' || event.status === 'published') {
      const updated = await prisma.communityEvent.update({
        where: { event_id: eventId },
        data: { status: 'published' },
      });

      await this.broadcastEventUpdate(eventId);

      return {
        publish_payment_required: false,
        published: true,
        status: updated.status,
        message: 'Event is already published and paid.',
      };
    }

    const rules = await PlatformSettingsService.getPlatformRules();

    const isFree = event.pricing_type === 'FREE' || event.event_type === 'free';
    const publishFee = isFree ? rules.free_event_publish_fee : rules.paid_event_publish_fee;

    if (publishFee > 0 && rules.payment_enabled) {
      const amountInPaise = Math.round(publishFee * 100);
      const order = await PaymentsService.createGatewayOrder({
        amountInPaise,
        currency: 'INR',
        receipt: `pub_rcpt_${Date.now()}`,
      });

      await prisma.communityEvent.update({
        where: { event_id: eventId },
        data: {
          publish_fee_amount: publishFee,
          publish_payment_status: 'PENDING',
          publish_razorpay_order_id: order.providerOrderId,
        },
      });

      const isProd = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';
      const key_id = process.env.RAZORPAY_KEY_ID || env.RAZORPAY_KEY_ID || (isProd ? '' : 'rzp_test_mock');
      if (isProd && (!key_id || key_id.startsWith('rzp_test_'))) {
        throw httpError(500, 'Razorpay live credentials not configured in production mode');
      }

      return {
        publish_payment_required: true,
        booking_id: `pub_${eventId}`,
        order_id: order.providerOrderId,
        razorpay_order_id: order.providerOrderId,
        amount_in_paise: amountInPaise,
        currency: 'INR',
        key_id,
        publish_fee: publishFee,
        commission_percentage: rules.paid_event_commission_percentage,
      };
    } else {
      // Payment not required or fee is 0 — Publish event directly
      const updated = await prisma.communityEvent.update({
        where: { event_id: eventId },
        data: {
          status: 'published',
          publish_payment_status: 'NOT_REQUIRED',
        },
      });

      await this.broadcastEventUpdate(eventId);

      return {
        publish_payment_required: false,
        published: true,
        status: updated.status,
        message: 'Event published successfully!',
      };
    }
  }

  static async verifyPublishPayment(eventId: string, hostUser: any, body: any) {
    const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
    if (!event) throw httpError(404, 'Event not found');
    if (event.host_id !== hostUser.user_id && hostUser.role !== 'admin') {
      throw httpError(403, 'Unauthorized to publish this event');
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;
    const orderId = razorpay_order_id || event.publish_razorpay_order_id;

    const isValid = PaymentsService.verifySignature(orderId, razorpay_payment_id, razorpay_signature);
    if (!isValid) {
      throw httpError(400, 'Publishing payment signature verification failed');
    }

    const updated = await prisma.communityEvent.update({
      where: { event_id: eventId },
      data: {
        status: 'published',
        publish_payment_status: 'COMPLETED',
      },
    });

    await this.broadcastEventUpdate(eventId);

    return {
      verified: true,
      published: true,
      status: updated.status,
      message: 'Payment verified and Event published successfully!',
    };
  }

  static async deleteEvent(eventId: string, user?: any) {
    if (user) {
      const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
      if (!event) throw httpError(404, 'Event not found');
      if (event.host_id !== user.user_id && user.role !== 'admin') {
        throw httpError(403, 'Unauthorized to delete this event');
      }
    }

    // Clean up Cloudflare R2 objects (cover / banner / gallery blobs) so a
    // deleted event never leaves orphaned media behind.
    try {
      const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
      const keys = new Set<string>();
      if (event) {
        const addKey = (value: unknown) => {
          if (typeof value === 'string') {
            const k = extractR2Key(value);
            if (k) keys.add(k);
          }
        };
        addKey(event.cover_thumbnail);
        addKey(event.banner_url);
        if (Array.isArray(event.gallery_urls)) event.gallery_urls.forEach(addKey);
      }
      if (keys.size > 0) await deleteObjects([...keys]);
    } catch (err) {
      // Non-fatal: DB delete should not be blocked by storage cleanup failure.
    }

    await prisma.communityEvent.delete({ where: { event_id: eventId } });
    await this.evictEventCache(eventId).catch(() => { });

    try {
      const { publishWsEvent } = await import('../../websocket/redisPubSub.js');
      await publishWsEvent('event', eventId, {
        type: 'EVENT_DELETED',
        event_id: eventId,
        payload: { event_id: eventId, status: 'deleted' },
      }).catch(() => { });
    } catch { /* best-effort: tolerate failure */ }

    return { success: true, message: 'Event deleted' };
  }

  static async duplicateEvent(eventId: string, user: any) {
    const original = await prisma.communityEvent.findUnique({
      where: { event_id: eventId },
      include: { ticket_types: true },
    });
    if (!original) throw httpError(404, 'Event not found');

    // Ownership check: only the event host (or an admin) may duplicate it —
    // otherwise anyone could copy ticket pricing / private event data.
    if (original.host_id !== user.user_id && !hasFullAdminAccess(user)) {
      throw httpError(403, 'Unauthorized to duplicate this event');
    }

    const newEventId = `evt_${Date.now()}`;
    const newEvent = await prisma.communityEvent.create({
      data: {
        event_id: newEventId,
        host_id: user.user_id,
        title: `${original.title} (Copy)`,
        subtitle: original.subtitle,
        description: original.description,
        category: original.category,
        event_type: original.event_type,
        pricing_type: original.pricing_type,
        publish_payment_status: 'NOT_REQUIRED',
        cover_thumbnail: original.cover_thumbnail,
        banner_url: original.banner_url,
        start_date: original.start_date,
        start_time: original.start_time,
        venue_name: original.venue_name,
        city: original.city,
        state: original.state,
        country: original.country,
        max_participants: original.max_participants,
        status: 'draft',
      },
    });

    let index = 0;
    for (const tt of original.ticket_types) {
      await prisma.eventTicketType.create({
        data: {
          ticket_type_id: `tt_${Date.now()}_${index++}`,
          event_id: newEvent.event_id,
          name: tt.name,
          description: tt.description,
          price: tt.price,
          quantity: tt.quantity,
        },
      });
    }

    await this.broadcastEventUpdate(newEvent.event_id);
    return newEvent;
  }

  static async getPublicHostProfile(hostId: string) {
    const host = await prisma.user.findUnique({
      where: { user_id: hostId },
      select: { user_id: true, name: true, picture: true, created_at: true },
    });
    if (!host) throw httpError(404, 'Host not found');

    const events = await prisma.communityEvent.findMany({
      where: { host_id: hostId, status: 'published', visibility: 'public' },
      orderBy: { start_date: 'asc' },
    });

    return { host, events };
  }

  static async checkInAttendee(eventId: string, qrCodeHash: string, hostUser: any) {
    const booking = await prisma.eventBooking.findFirst({
      where: { event_id: eventId, qr_code_hash: qrCodeHash },
    });

    if (!booking) throw httpError(404, 'Invalid ticket QR pass');
    if (booking.checked_in) {
      return { success: false, message: 'Already checked in', booking };
    }

    const updated = await prisma.eventBooking.update({
      where: { booking_id: booking.booking_id },
      data: { checked_in: true, checked_in_at: new Date(), status: 'checked_in' },
    });

    await this.broadcastEventUpdate(eventId);

    return { success: true, message: 'Checked in successfully!', booking: updated };
  }

  static async postAnnouncement(eventId: string, title: string, content: string, hostUser: any) {
    const authorId = typeof hostUser === 'string' ? hostUser : hostUser?.user_id || 'host';

    const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
    if (!event) throw httpError(404, 'Event not found');
    if (event.host_id !== authorId && !hasFullAdminAccess(typeof hostUser === 'string' ? null : hostUser)) {
      throw httpError(403, 'Unauthorized to post announcements for this event');
    }

    const anc = await prisma.eventAnnouncement.create({
      data: {
        announcement_id: `anc_${Date.now()}`,
        author_id: authorId,
        event_id: eventId,
        title,
        content,
      },
    });

    await this.broadcastEventUpdate(eventId);
    return anc;
  }

  static async postReview(eventId: string, rating: number, comment: string, user: any) {
    const rev = await prisma.eventReview.create({
      data: {
        review_id: `rev_${Date.now()}`,
        event_id: eventId,
        user_id: user.user_id,
        user_name: user.name || 'Anonymous',
        user_pic: user.picture || '',
        rating,
        comment,
      },
    });

    await this.broadcastEventUpdate(eventId);
    return rev;
  }

  public static async broadcastEventUpdate(eventId: string, customType = 'TICKET_AVAILABILITY_UPDATED') {
    try {
      await this.evictEventCache();
      const details = await this.getEventDetails(eventId, undefined, true);
      if (details) {
        const { publishWsEvent } = await import('../../websocket/redisPubSub.js');
        const ticketTypesList = (details.ticket_types || []).map((t: any) => ({
          ticket_type_id: t.ticket_type_id,
          name: t.name,
          description: t.description || '',
          price: Number(t.price),
          quantity: t.quantity,
          quantity_sold: t.quantity_sold ?? t.booked_count ?? 0,
          reserved_quantity: t.reserved_quantity ?? 0,
          available: Math.max(0, (t.quantity || 0) - ((t.quantity_sold ?? t.booked_count ?? 0) + (t.reserved_quantity ?? 0))),
        }));

        const payload = {
          ...details,
          event_id: eventId,
          ticket_types: ticketTypesList,
          total_available: details.seats_remaining ?? ticketTypesList.reduce((acc: number, t: any) => acc + t.available, 0),
        };

        await publishWsEvent('event', eventId, {
          type: customType,
          event_id: eventId,
          payload,
        }).catch(() => { });
      }
    } catch {
      /* ignore */
    }
  }

  private static async unlinkMatchingKeys(pattern: string): Promise<void> {
    if (!redisManager.available || !redisManager.client) return;
    try {
      const stream = redisManager.client.scanStream({ match: pattern, count: 500 });
      let batch: string[] = [];
      for await (const keys of stream) {
        if (keys && keys.length > 0) {
          batch.push(...keys);
          if (batch.length >= 500) {
            const toDelete = batch;
            batch = [];
            if (typeof redisManager.client.unlink === 'function') {
              await redisManager.client.unlink(...toDelete).catch(() => { });
            } else {
              await redisManager.client.del(...toDelete).catch(() => { });
            }
          }
        }
      }
      if (batch.length > 0) {
        if (typeof redisManager.client.unlink === 'function') {
          await redisManager.client.unlink(...batch).catch(() => { });
        } else {
          await redisManager.client.del(...batch).catch(() => { });
        }
      }
    } catch {
      /* non-blocking: cache invalidation failure must not fail business flow */
    }
  }

  public static async getEventsByHost(hostUserId: string) {
    const events = await prisma.communityEvent.findMany({
      where: { host_id: hostUserId },
      include: {
        ticket_types: true,
        _count: { select: { bookings: true, reviews: true } },
      },
      orderBy: { created_at: 'desc' },
    });

    const eventIds = events.map((e) => e.event_id);
    const confirmedBookings = await prisma.eventBooking.groupBy({
      by: ['event_id'],
      where: {
        event_id: { in: eventIds },
        status: { in: ['confirmed', 'checked_in'] },
      },
      _sum: { ticket_count: true },
    });

    const bookedTicketsMap = new Map<string, number>();
    for (const b of confirmedBookings) {
      bookedTicketsMap.set(b.event_id, b._sum.ticket_count || 0);
    }

    return events.map((e) => {
      const ticketCapacitySum = e.ticket_types && e.ticket_types.length > 0
        ? e.ticket_types.reduce((acc, t) => acc + (t.quantity || 0), 0)
        : e.max_participants;
      const totalCapacity = ticketCapacitySum || e.max_participants || 10;

      const ticketsSoldSum = bookedTicketsMap.get(e.event_id) ?? (e.ticket_types && e.ticket_types.length > 0
        ? e.ticket_types.reduce((acc, t) => acc + (t.quantity_sold || 0), 0)
        : e._count.bookings);

      const paidPrices = e.ticket_types.map((t) => Number(t.price)).filter((p) => p > 0);
      const minPrice = paidPrices.length > 0 ? Math.min(...paidPrices) : 0;

      const img = e.cover_thumbnail || e.banner_url || '';

      return {
        id: e.event_id,
        event_id: e.event_id,
        title: e.title,
        subtitle: e.subtitle || '',
        description: e.description || '',
        category: e.category,
        event_type: e.event_type,
        pricing_type: e.pricing_type,
        city: e.city,
        state: e.state || '',
        country: e.country || 'India',
        venue_name: e.venue_name || '',
        location_name: e.venue_name || e.city || 'India',
        start_date: e.start_date,
        start_time: e.start_time,
        end_date: e.end_date || e.start_date,
        end_time: e.end_time || '',
        total_tickets: totalCapacity,
        total_capacity: totalCapacity,
        sold_tickets: ticketsSoldSum,
        available_capacity: Math.max(0, totalCapacity - ticketsSoldSum),
        seats_remaining: Math.max(0, totalCapacity - ticketsSoldSum),
        ticket_price: minPrice,
        price: minPrice,
        status: (e.status || 'PUBLISHED').toUpperCase(),
        image_url: img,
        cover_image: img,
        ticket_types: e.ticket_types,
        created_at: e.created_at.toISOString(),
      };
    });
  }

  public static async getHostEventSettlements(hostUserId: string) {
    const events = await prisma.communityEvent.findMany({
      where: { host_id: hostUserId },
      include: {
        bookings: {
          where: { status: { in: ['confirmed', 'checked_in'] } },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    return events.map((e) => {
      const ticketsSold = e.bookings.reduce((sum, b) => sum + (b.ticket_count || 1), 0);
      const gross = e.bookings.reduce((sum, b) => sum + (b.total_price || 0), 0);
      const platformFee = e.bookings.reduce((sum, b) => sum + (b.commission_amount || 0), 0);
      const gstDeduction = Number((platformFee * 0.18).toFixed(2));
      const net = e.bookings.reduce((sum, b) => sum + (b.settlement_amount || 0), 0);
      const isCompleted = e.status.toLowerCase() === 'completed';

      return {
        id: e.event_id,
        eventTitle: e.title,
        date: e.start_date,
        ticketsSold,
        grossAmount: gross,
        platformFee,
        gstDeduction,
        netSettlement: net > 0 ? net : Math.max(0, gross - platformFee - gstDeduction),
        payoutStatus: isCompleted ? 'SETTLED' : 'PROCESSING',
        bankRef: e.event_id,
      };
    });
  }

  public static async getHostEventAttendees(hostUserId: string, eventId?: string) {
    const bookings = await prisma.eventBooking.findMany({
      where: {
        event: { host_id: hostUserId },
        ...(eventId ? { event_id: eventId } : {}),
        status: { in: ['confirmed', 'checked_in'] },
      },
      include: {
        event: { select: { title: true } },
        ticket_type: true,
        user: { select: { name: true, email: true, phone: true } },
      },
      orderBy: { created_at: 'desc' },
    });

    return bookings.map((b) => ({
      id: b.booking_id,
      ticketCode: b.booking_reference || b.order_reference || b.qr_code_hash || b.booking_id,
      name: b.participant_name || b.user?.name || 'Guest',
      email: b.participant_email || b.user?.email || '—',
      phone: b.participant_phone || b.user?.phone || '—',
      eventTitle: b.event?.title || 'Hosted Event',
      eventId: b.event_id,
      tier: b.ticket_type?.name || 'Standard Pass',
      checkedIn: Boolean(b.checked_in),
      checkedInAt: b.checked_in_at
        ? new Date(b.checked_in_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : undefined,
    }));
  }

  public static async getEventAnalytics(eventId: string, hostUserId: string) {
    const event = await prisma.communityEvent.findUnique({
      where: { event_id: eventId },
      include: { ticket_types: true },
    });

    if (!event) throw httpError(404, 'Event not found');
    if (event.host_id !== hostUserId) throw httpError(403, 'Forbidden');

    const bookings = await prisma.eventBooking.findMany({
      where: {
        event_id: eventId,
        status: { in: ['confirmed', 'checked_in'] },
      },
    });

    const totalTicketsSold = bookings.reduce((sum, b) => sum + (b.ticket_count || 1), 0);
    const totalGross = bookings.reduce((sum, b) => sum + (b.total_price || 0), 0);
    const totalCommission = bookings.reduce((sum, b) => sum + (b.commission_amount || 0), 0);
    const totalNet = bookings.reduce((sum, b) => sum + (b.settlement_amount || 0), 0);
    const checkedInCount = bookings.filter((b) => b.checked_in).length;

    const ticketCapacity = event.ticket_types.reduce((acc, t) => acc + (t.quantity || 0), 0) || event.max_participants || 10;

    return {
      event_id: eventId,
      title: event.title,
      total_tickets: ticketCapacity,
      sold_tickets: totalTicketsSold,
      available_tickets: Math.max(0, ticketCapacity - totalTicketsSold),
      check_ins: checkedInCount,
      gross_revenue: totalGross,
      platform_commission: totalCommission,
      net_revenue: totalNet,
    };
  }

  public static async evictExploreCache(): Promise<void> {
    await this.unlinkMatchingKeys('cache:events:explore:*');
  }

  public static async evictEventCache(eventId?: string): Promise<void> {
    if (eventId) {
      await Promise.all([
        this.unlinkMatchingKeys(`cache:events:detail:v2:${eventId}:*`),
        this.unlinkMatchingKeys(`cache:events:detail:${eventId}:*`),
        this.evictExploreCache(),
      ]);
    } else {
      await this.unlinkMatchingKeys('cache:events:*');
    }
  }
}

