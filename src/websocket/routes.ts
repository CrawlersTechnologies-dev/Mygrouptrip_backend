import type { FastifyInstance } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import { chatManager, trackManager, notifManager, bookingManager, eventInventoryManager, tripInventoryManager, agencyChatManager } from './manager.js';
import { publishWsEvent } from './redisPubSub.js';
import { wsAuthenticate, type WsAuthOptions } from './wsAuth.js';
import { prisma } from '../shared/database/prisma.client.js';
import {
  saveAndBroadcastChat,
  editChatMessage,
  deleteChatMessage,
} from '../modules/chat/chat.service.js';
import { HttpError } from '../utils/httpError.js';
import { canAccessTripChat } from '../modules/chat/chat.auth.js';
import { resolveCanonicalTripId } from '../modules/trips/tripIdResolver.js';
import { logger } from '../utils/logger.js';
import { AgencyChatService } from '../modules/agency/agency-chat.service.js';

/**
 * Resolve the WS caller's token without requiring it in the URL query string.
 * Order: httpOnly `access_token` cookie -> `Sec-WebSocket-Protocol` subprotocol
 * (`mgt_token,<jwt>`) -> legacy `?token=` query param (kept only so existing
 * long-lived connections and non-browser clients keep working; new clients must
 * rely on the cookie). Never logs or stores the token here.
 */
function wsAuthToken(req: { cookies?: Record<string, string | undefined>; headers?: Record<string, string | string[] | undefined>; query?: unknown }): string {
  const cookie = req?.cookies?.access_token;
  if (cookie) return cookie;
  const proto = String(req?.headers?.['sec-websocket-protocol'] || '');
  const parts = proto.split(',').map((s: string) => s.trim()).filter(Boolean);
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === 'mgt_token' && parts[i + 1]) return parts[i + 1];
  }
  const q = (req?.query ?? {}) as Record<string, string | undefined>;
  return String(q?.token ?? '');
}

/**
 * Register WebSocket routes served by the Fastify backend.
 */
export function registerWebSocketRoutes(app: FastifyInstance): void {
  // Chat room — path the frontend actually uses
  app.get('/api/ws/trips/:trip_id/chat', { websocket: true }, async (socket, req) => {
    const { trip_id } = req.params as { trip_id: string };
    await handleChat(socket as unknown as WebSocket, await resolveCanonicalTripId(trip_id), wsAuthToken(req));
  });

  // Live tracking / trip room — path the frontend actually uses
  app.get('/api/ws/trips/:trip_id/track', { websocket: true }, async (socket, req) => {
    const { trip_id } = req.params as { trip_id: string };
    await handleTracking(socket as unknown as WebSocket, await resolveCanonicalTripId(trip_id), wsAuthToken(req));
  });

  // Notifications channel
  app.get('/api/ws/notifications', { websocket: true }, async (socket, req) => {
    await handleNotifications(socket as unknown as WebSocket, wsAuthToken(req));
  });

  // Real-time booking payment status channel
  app.get('/api/ws/bookings/:booking_id', { websocket: true }, async (socket, req) => {
    const { booking_id } = req.params as { booking_id: string };
    await handleBookingWs(socket as unknown as WebSocket, booking_id, wsAuthToken(req));
  });

  // Real-time event ticket availability channel (Supports guests & authenticated users)
  app.get('/api/ws/events', { websocket: true }, async (socket) => {
    await handleEventInventoryWs(socket as unknown as WebSocket, 'all');
  });

  app.get('/api/ws/events/:event_id', { websocket: true }, async (socket, req) => {
    const { event_id } = req.params as { event_id: string };
    await handleEventInventoryWs(socket as unknown as WebSocket, event_id);
  });

  // Real-time agency trip seat inventory & booking availability channel
  app.get('/api/ws/trips/inventory', { websocket: true }, async (socket) => {
    await handleTripInventoryWs(socket as unknown as WebSocket, 'all');
  });

  app.get('/api/ws/trips/:trip_id/inventory', { websocket: true }, async (socket, req) => {
    const { trip_id } = req.params as { trip_id: string };
    await handleTripInventoryWs(socket as unknown as WebSocket, trip_id);
  });

  // Real-time traveler <-> tour operator inquiry chat channel
  app.get('/api/ws/chat/:conversation_id', { websocket: true }, async (socket, req) => {
    const { conversation_id } = req.params as { conversation_id: string };
    await handleAgencyChat(socket as unknown as WebSocket, conversation_id, wsAuthToken(req));
  });
}

// -----------------------------------------------------------------------------
// Handlers
// -----------------------------------------------------------------------------

// Sockets that accept writes or deliver pass credentials refuse tokens whose revocation
// state is unknown; notification sockets fail open.
const WRITE_SOCKET_AUTH: WsAuthOptions = { failClosedWhenRevocationUnknown: true };
function safeSendJson(ws: WebSocket, obj: Record<string, unknown>): void {
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    /* ignore */
  }
}

function parseMessage(raw: unknown): Record<string, unknown> | null {
  let s: string;
  if (Buffer.isBuffer(raw)) s = raw.toString('utf8');
  else if (Array.isArray(raw)) s = Buffer.concat(raw as Buffer[]).toString('utf8');
  else if (raw instanceof ArrayBuffer) s = Buffer.from(raw).toString('utf8');
  else if (typeof raw === 'string') s = raw;
  else return null;
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function handleChat(ws: WebSocket, trip_id: string, token: string): Promise<void> {
  const user = await wsAuthenticate(token, WRITE_SOCKET_AUTH);
  if (!user) {
    try {
      ws.close(4401);
    } catch {
      /* ignore */
    }
    return;
  }

  // Canonical authorization verification before joining room
  const access = await canAccessTripChat(user.user_id, trip_id);
  if (!access || !access.authorized) {
    try {
      safeSendJson(ws, {
        type: 'error',
        error: 'Forbidden',
        detail: 'Access denied: Departure group chat is only accessible to confirmed travelers and authorized operators.',
      });
      ws.close(4403, 'Forbidden: Not an authorized member of this trip or departure');
    } catch {
      /* ignore */
    }
    return;
  }

  const effectiveRoomId = access.room_id || trip_id;
  chatManager.add(effectiveRoomId, ws, user.user_id);
  safeSendJson(ws, {
    type: 'connected',
    user_id: user.user_id,
    room_id: effectiveRoomId,
    role: access.role,
    is_operator: access.isOperator,
  });

  ws.on('message', (raw: unknown) => {
    void (async () => {
      const payload = parseMessage(raw);
      if (!payload) return;
      const ptype = String(payload.type ?? 'message');
      if (ptype === 'ping') {
        safeSendJson(ws, { type: 'pong' });
        return;
      }
      try {
        if (ptype === 'message') {
          await saveAndBroadcastChat(
            effectiveRoomId,
            user,
            String(payload.text ?? '') || '',
            (payload.image as string | undefined) ?? null,
            payload.audio_b64 as string | undefined,
            payload.audio_mime as string | undefined,
            payload.audio_duration_ms as number | undefined,
            payload.reply_to_id as string | undefined,
            payload.reply_to_text as string | undefined,
            payload.reply_to_user_name as string | undefined,
          );

        } else if (ptype === 'edit') {
          const msg_id = payload.msg_id as string | undefined;
          if (msg_id) await editChatMessage(effectiveRoomId, msg_id, user.user_id, String(payload.text ?? ''));
        } else if (ptype === 'delete') {
          const msg_id = payload.msg_id as string | undefined;
          if (msg_id) await deleteChatMessage(effectiveRoomId, msg_id, user.user_id);
        }
      } catch (err) {
        const detail = err instanceof HttpError ? err.message : (err as Error).message;
        safeSendJson(ws, { type: 'error', detail });
      }
    })().catch((err) => { logger.warn({ err }, '[WS_TRIP] Unhandled chat frame error'); });
  });

  ws.on('close', () => chatManager.remove(effectiveRoomId, ws));
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'chat ws error');
    chatManager.remove(effectiveRoomId, ws);
  });
}

export async function handleTracking(ws: WebSocket, trip_id: string, token: string): Promise<void> {
  const user = await wsAuthenticate(token, WRITE_SOCKET_AUTH);
  if (!user) {
    try {
      ws.close(4401);
    } catch {
      /* ignore */
    }
    return;
  }
  // Canonical authorization verification for tracking room
  const trip = await prisma.trip.findUnique({
    where: { trip_id },
    include: {
      host_profile: {
        include: {
          members: {
            where: { user_id: user.user_id, status: 'ACTIVE' },
          },
        },
      },
    },
  });

  const isTripLeader = trip?.leader_id === user.user_id;
  const isHostOwner = trip?.host_profile?.user_id === user.user_id;
  const isHostTeamMember = Boolean(
    trip?.host_profile?.members &&
    trip.host_profile.members.some((m) =>
      ['OWNER', 'ADMIN', 'MANAGER', 'STAFF'].includes(m.role)
    )
  );

  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id, user_id: user.user_id } },
  });

  const isApprovedMember = Boolean(
    member &&
    (member.request_status === 'approved' || member.request_status === 'active') &&
    member.status !== 'not_going'
  );

  if (!isTripLeader && !isHostOwner && !isHostTeamMember && !isApprovedMember) {
    try {
      safeSendJson(ws, {
        type: 'error',
        error: 'Forbidden',
        detail: 'Access denied: Live location tracking is only accessible to approved trip members and leaders.',
      });
      ws.close(4403, 'Forbidden: Not an approved member of this trip');
    } catch {
      /* ignore */
    }
    return;
  }
  trackManager.add(trip_id, ws, user.user_id);
  safeSendJson(ws, { type: 'connected', user_id: user.user_id });

  ws.on('message', (raw: unknown) => {
    void (async () => {
      const payload = parseMessage(raw);
      if (!payload) return;
      const ptype = String(payload.type ?? '');
      if (ptype === 'ping') {
        safeSendJson(ws, { type: 'pong' });
        return;
      }
      if (ptype === 'location') {
        const lat = Number(payload.lat);
        const lng = Number(payload.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          safeSendJson(ws, { type: 'error', detail: 'Invalid location' });
          return;
        }
        const speed = Number(payload.speed ?? 0) || 0;
        const heading = Number(payload.heading ?? 0) || 0;
        const ts = new Date();
        await prisma.location.create({
          data: { trip_id, user_id: user.user_id, lat, lng, speed, heading, ts },
        });
        await trackManager.broadcast(trip_id, {
          type: 'location',
          data: {
            trip_id,
            user_id: user.user_id,
            name: user.name,
            lat,
            lng,
            speed,
            heading,
            ts: ts.toISOString(),
          },
        });
      }
    })().catch((err) => { logger.warn({ err }, '[WS_TRACK] Unhandled chat frame error'); });
  });

  ws.on('close', () => trackManager.remove(trip_id, ws));
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'track ws error');
    trackManager.remove(trip_id, ws);
  });
}

async function handleNotifications(ws: WebSocket, token: string): Promise<void> {
  const user = await wsAuthenticate(token);
  if (!user) {
    try {
      ws.close(4401);
    } catch {
      /* ignore */
    }
    return;
  }
  notifManager.add(user.user_id, ws);
  safeSendJson(ws, { type: 'connected', user_id: user.user_id });

  ws.on('message', (raw: unknown) => {
    const payload = parseMessage(raw);
    if (payload && payload.type === 'ping') safeSendJson(ws, { type: 'pong' });
  });
  ws.on('close', () => notifManager.remove(user.user_id, ws));
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'notif ws error');
    notifManager.remove(user.user_id, ws);
  });
}

async function handleBookingWs(ws: WebSocket, booking_id: string, token: string): Promise<void> {
  const user = await wsAuthenticate(token, WRITE_SOCKET_AUTH);
  if (!user) {
    try {
      ws.close(4401);
    } catch {
      /* ignore */
    }
    return;
  }

  const booking = await prisma.eventBooking.findUnique({
    where: { booking_id },
    select: { booking_id: true, user_id: true, status: true, payment_status: true, qr_code_hash: true },
  }).catch(() => null);

  // Unknown and foreign bookings close identically so booking ids cannot be probed.
  if (!booking || booking.user_id !== user.user_id) {
    try {
      ws.close(4403);
    } catch {
      /* ignore */
    }
    return;
  }

  bookingManager.add(booking_id, ws);
  safeSendJson(ws, {
    type: 'INITIAL_STATE',
    booking_id,
    status: booking.status,
    payment_status: booking.payment_status,
    qr_code_hash: booking.status === 'confirmed' ? booking.qr_code_hash : null,
  });

  ws.on('message', (raw: unknown) => {
    const payload = parseMessage(raw);
    if (payload && payload.type === 'ping') safeSendJson(ws, { type: 'pong' });
  });

  ws.on('close', () => bookingManager.remove(booking_id, ws));
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'booking ws error');
    bookingManager.remove(booking_id, ws);
  });
}

async function handleEventInventoryWs(ws: WebSocket, event_id: string): Promise<void> {
  eventInventoryManager.add(event_id, ws);
  safeSendJson(ws, { type: 'connected', event_id });

  const sendEventState = async (targetId: string) => {
    try {
      const { EventsService } = await import('../modules/events/events.service.js');
      const details = await EventsService.getEventDetails(targetId);
      if (details) {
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

        safeSendJson(ws, {
          type: 'TICKET_AVAILABILITY_UPDATED',
          event_id: targetId,
          payload: {
            ...details,
            event_id: targetId,
            ticket_types: ticketTypesList,
            total_available: details.seats_remaining ?? ticketTypesList.reduce((acc: number, t: any) => acc + t.available, 0),
          },
        });
      }
    } catch {
      /* ignore */
    }
  };

  sendEventState(event_id);

  ws.on('message', (raw: unknown) => {
    const payload = parseMessage(raw);
    if (!payload) return;
    const ptype = String(payload.type ?? '');
    if (ptype === 'ping') {
      safeSendJson(ws, { type: 'pong' });
      return;
    }
    if (ptype === 'JOIN_EVENT_ROOM') {
      const targetEventId = String(payload.event_id || event_id);
      eventInventoryManager.add(targetEventId, ws);
      safeSendJson(ws, { type: 'joined_room', event_id: targetEventId });
      sendEventState(targetEventId);
    }
  });

  ws.on('close', () => eventInventoryManager.remove(event_id, ws));
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'event inventory ws error');
    eventInventoryManager.remove(event_id, ws);
  });
}

async function handleTripInventoryWs(ws: WebSocket, trip_id: string): Promise<void> {
  tripInventoryManager.add(trip_id, ws);
  safeSendJson(ws, { type: 'connected', trip_id });

  const sendTripState = async (targetId: string) => {
    if (targetId === 'all') return;
    try {
      const { getTripInventorySnapshot } = await import('../modules/trips/trips.service.js');
      const snapshot = await getTripInventorySnapshot(targetId);
      if (snapshot) {
        safeSendJson(ws, {
          type: 'INITIAL_STATE',
          ...snapshot,
        });
      }
    } catch {
      /* ignore */
    }
  };

  sendTripState(trip_id);

  ws.on('message', (raw: unknown) => {
    const payload = parseMessage(raw);
    if (!payload) return;
    const ptype = String(payload.type ?? '');
    if (ptype === 'ping') {
      safeSendJson(ws, { type: 'pong' });
      return;
    }
    if (ptype === 'JOIN_TRIP_ROOM') {
      const targetTripId = String(payload.trip_id || payload.tripId || trip_id);
      tripInventoryManager.add(targetTripId, ws);
      safeSendJson(ws, { type: 'joined_room', trip_id: targetTripId });
      sendTripState(targetTripId);
    }
  });

  ws.on('close', () => tripInventoryManager.remove(trip_id, ws));
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'trip inventory ws error');
    tripInventoryManager.remove(trip_id, ws);
  });
}

async function handleAgencyChat(ws: WebSocket, conversation_id: string, token: string): Promise<void> {
  const user = await wsAuthenticate(token, WRITE_SOCKET_AUTH);
  if (!user) {
    try {
      ws.close(4401);
    } catch {
      /* ignore */
    }
    return;
  }

  const conversation = await prisma.agencyConversation.findUnique({
    where: { conversation_id },
    include: { host_profile: { select: { user_id: true, host_id: true } } },
  });

  if (!conversation) {
    try {
      ws.close(4404);
    } catch {
      /* ignore */
    }
    return;
  }

  const isAgency = conversation.host_profile?.user_id === user.user_id || conversation.host_profile?.host_id === user.user_id;
  const isCustomer = conversation.customer_id === user.user_id;

  if (!isAgency && !isCustomer) {
    try {
      ws.close(4403);
    } catch {
      /* ignore */
    }
    return;
  }

  const role = isAgency ? 'agency' : 'customer';

  agencyChatManager.add(conversation_id, ws);
  safeSendJson(ws, {
    type: 'connected',
    conversation_id,
    user_id: user.user_id,
    role,
  });

  // Broadcast presence online
  void publishWsEvent('agency_chat', conversation_id, {
    type: 'presence',
    user_id: user.user_id,
    status: 'online',
    role,
  });

  ws.on('message', (raw: unknown) => {
    // Every branch below awaits something that can reject (DB lookup, service
    // authorization, pub/sub). Without a terminal catch a single rejected
    // promise becomes an uncaughtException — Node >=15 exits the process on
    // unhandled rejections, so one bad frame from a client would take the
    // whole server down. Authorization is enforced at handshake, but a thread
    // can be deleted or auto-merged while this socket is still open.
    void (async () => {
      const payload = parseMessage(raw);
      if (!payload) return;
      const ptype = String(payload.type ?? '');

      if (ptype === 'ping') {
        safeSendJson(ws, { type: 'pong' });
        return;
      }

      if (ptype === 'typing') {
        const isTyping = Boolean(payload.is_typing ?? payload.typing ?? true);
        try {
          await publishWsEvent('agency_chat', conversation_id, {
            type: 'typing',
            user_id: user.user_id,
            is_typing: isTyping,
            role,
          });
        } catch (err) {
          logger.warn({ err }, '[WS_CHAT] Failed to broadcast typing event');
        }
        return;
      }

      if (ptype === 'read' || ptype === 'read_status') {
        // Persist the read receipt. Previously this frame only echoed a
        // broadcast without touching the DB, so a client using the socket to
        // signal "I have read this" never actually produced a read_at.
        // AgencyChatService.markConversationAsRead authorizes the sender and
        // broadcasts `read_status` itself, so we must not publish twice here.
        try {
          await AgencyChatService.markConversationAsRead(user.user_id, conversation_id);
        } catch (err) {
          // e.g. the thread was deleted or merged away after this socket opened.
          const detail = err instanceof HttpError ? err.message : (err as Error).message;
          logger.warn({ err, conversation_id }, '[WS_CHAT] Failed to record read receipt');
          safeSendJson(ws, { type: 'error', detail });
        }
        return;
      }

      if (ptype === 'message' || ptype === 'send_message' || ptype === 'new_message') {
        const text = String(payload.text ?? payload.message ?? '').trim();
        if (!text) return;
        try {
          const created = await AgencyChatService.sendConversationMessage(
            user.user_id,
            conversation_id,
            text,
            String(payload.sender_role || payload.role || '')
          );
          safeSendJson(ws, {
            type: 'message_sent',
            temp_id: payload.temp_id,
            data: created,
          });
        } catch (err) {
          const detail = err instanceof HttpError ? err.message : (err as Error).message;
          safeSendJson(ws, { type: 'error', detail, temp_id: payload.temp_id });
        }
      }
    })().catch((err) => {
      // Terminal guard: no frame may ever reject into an uncaughtException.
      logger.warn({ err, conversation_id }, '[WS_CHAT] Unhandled chat frame error');
    });
  });

  const cleanup = () => {
    agencyChatManager.remove(conversation_id, ws);
    void publishWsEvent('agency_chat', conversation_id, {
      type: 'presence',
      user_id: user.user_id,
      status: 'offline',
      role,
    });
  };

  ws.on('close', cleanup);
  ws.on('error', (err: Error) => {
    logger.warn({ err }, 'agency chat ws error');
    cleanup();
  });
}


