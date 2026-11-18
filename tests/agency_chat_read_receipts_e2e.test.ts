import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { AddressInfo } from 'net';
import { WebSocket as UndiciWebSocket } from 'undici';

import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { AgencyChatService } from '../src/modules/agency/agency-chat.service.js';

// In Node < 22 (such as GitHub Actions CI running Node 20), WebSocket is not exposed globally.
// Fall back to undici's standard WHATWG WebSocket implementation.
const globalWs = (globalThis as Record<string, unknown>).WebSocket;
const ClientWebSocket = (globalWs ?? UndiciWebSocket) as typeof UndiciWebSocket;
if (typeof (globalThis as Record<string, unknown>).WebSocket === 'undefined') {
  (globalThis as Record<string, unknown>).WebSocket = ClientWebSocket;
}

/**
 * End-to-end read-receipt flow over a real HTTP server and real WebSockets.
 *
 * Covers the journey the partner's double tick depends on:
 *   agency sends -> traveler views -> read receipt persists -> operator
 *   receives read_status over the socket -> the traveler's next load shows the
 *   thread as already read (so no redundant receipt is fired).
 *
 * The pub/sub module is deliberately NOT mocked: with Redis inactive it falls
 * back to `agencyChatManager.broadcastLocal`, so frames really traverse the
 * socket stack. Prisma is replaced with a small in-memory store so state
 * genuinely flows between requests instead of being asserted in isolation.
 */

const CONV = 'conv_e2e_1';
const AGENCY_USER = 'user_agency_e2e';
const TRAVELER_USER = 'user_traveler_e2e';
const HOST_ID = 'host_e2e_1';

type Row = {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  sender_role: 'AGENCY' | 'CUSTOMER';
  message: string;
  created_at: Date;
  read_at: Date | null;
};

/** In-memory message table, shared by every mocked prisma call. */
let store: Row[] = [];
let seq = 0;
let conversationExists = true;
let conversationStatus = 'active';

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

/**
 * Shared conversation row. `findUnique` (WS handshake) and `findFirst`
 * (getOrCreateConversation) must return the same shape.
 */
let hostOwnerId = AGENCY_USER;
const conversationRow = () => ({
  conversation_id: CONV,
  customer_id: TRAVELER_USER,
  host_profile_id: HOST_ID,
  host_profile: { user_id: hostOwnerId, host_id: null, display_name: 'Agency', logo_url: null },
  customer: { user_id: TRAVELER_USER, name: 'Traveler', email: 't@test.local', phone: null, picture: null },
  tour_id: null,
  trip_id: null,
  trip_name: 'Test Trip',
  tour: null,
  trip: null,
  status: conversationStatus,
  last_message_text: store[store.length - 1]?.message ?? '',
  last_message_at: store[store.length - 1]?.created_at ?? new Date(),
  updated_at: new Date(),
  messages: store.filter((r) => r.conversation_id === CONV),
});

let app: Awaited<ReturnType<typeof buildApp>>;
let baseUrl: string;
const sockets: UndiciWebSocket[] = [];

type Frame = Record<string, unknown>;

/** Frame collector for a connected client. */
function track(ws: UndiciWebSocket): Frame[] {
  const frames: Frame[] = [];
  ws.addEventListener('message', (event) => {
    try { frames.push(JSON.parse(String(event.data))); } catch { /* ignore */ }
  });
  sockets.push(ws);
  return frames;
}

const waitFor = async <T>(fn: () => T | undefined, ms = 3000): Promise<T> => {
  const started = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() - started > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const connect = (userId: string, convId = CONV): Promise<{ ws: UndiciWebSocket; frames: Frame[] }> => {
  const token = signAccessToken(userId, `${userId}@test.local`);
  const url = `${baseUrl.replace(/^http/, 'ws')}/api/ws/chat/${convId}`;
  const ws = new ClientWebSocket(url, ['mgt_token', token]) as unknown as UndiciWebSocket;
  const frames = track(ws);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket open timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve({ ws, frames }); });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      // The server rejects non-participants during the handshake (4403/4404).
      reject(new Error('handshake rejected or failed'));
    });
  });
};

const openSockets = async () => {
  const agency = await connect(AGENCY_USER);
  const traveler = await connect(TRAVELER_USER);
  // Both handshakes must have been authorized by the server.
  await waitFor(() => agency.frames.find((f) => f.type === 'connected'));
  await waitFor(() => traveler.frames.find((f) => f.type === 'connected'));
  return { agency, traveler };
};

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandled);

  // ---- prisma fake -------------------------------------------------------
  prisma.user.findUnique = (async ({ where }: any) => ({
    user_id: where.user_id,
    name: where.user_id === AGENCY_USER ? 'Agency' : 'Traveler',
    email: `${where.user_id}@test.local`,
    phone: null,
    picture: null,
    role: 'user',
  })) as any;
  prisma.userSession.findFirst = (async () => null) as any;

  prisma.agencyConversation.findUnique = (async ({ where }: any) => {
    if (!conversationExists || where.conversation_id !== CONV) return null;
    return conversationRow();
  }) as any;

  prisma.agencyConversation.findFirst = (async ({ where }: any) => {
    if (!conversationExists) return null;
    if (where.customer_id && where.customer_id !== TRAVELER_USER) return null;
    if (where.host_profile_id && where.host_profile_id !== HOST_ID) return null;
    return conversationRow();
  }) as any;

  // getOrCreateConversation must never reach a real INSERT here.
  prisma.agencyConversation.create = (async () => {
    throw new Error('unexpected conversation create in E2E fake');
  }) as any;

  prisma.hostProfile.findFirst = (async () => ({
    host_id: HOST_ID, user_id: AGENCY_USER, display_name: 'Agency', logo_url: null,
  })) as any;
  prisma.hostProfile.findUnique = (async () => ({
    host_id: HOST_ID, user_id: AGENCY_USER, display_name: 'Agency', logo_url: null,
  })) as any;

  prisma.agencyConversation.update = (async ({ data }: any) => {
    conversationStatus = data.status ?? conversationStatus;
    return { conversation_id: CONV };
  }) as any;

  prisma.agencyConversationMessage.create = (async ({ data }: any) => {
    const row: Row = {
      message_id: `msg_${++seq}`,
      conversation_id: data.conversation_id,
      sender_id: data.sender_id,
      sender_role: data.sender_role,
      message: data.message,
      created_at: new Date(),
      read_at: data.read_at ?? null,
    };
    store.push(row);
    return row;
  }) as any;

  prisma.agencyConversationMessage.updateMany = (async ({ where, data }: any) => {
    let count = 0;
    for (const row of store) {
      if (row.conversation_id !== where.conversation_id) continue;
      if (where.sender_id?.not && row.sender_id === where.sender_id.not) continue;
      if (where.read_at === null && row.read_at !== null) continue;
      row.read_at = data.read_at;
      count += 1;
    }
    return { count };
  }) as any;

  prisma.agencyConversationMessage.findMany = (async ({ where }: any) =>
    store.filter((r) => r.conversation_id === where.conversation_id)
  ) as any;

  try {
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  } catch (err: any) {
    if (err?.code === 'EPERM') {
      return;
    }
    throw err;
  }
});

afterAll(async () => {
  process.off('unhandledRejection', onUnhandled);
  for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } }
  await app?.close();
});

beforeEach((context) => {
  if (!baseUrl) {
    context.skip();
    return;
  }
  store = [];
  seq = 0;
  conversationExists = true;
  conversationStatus = 'active';
  hostOwnerId = AGENCY_USER;
  unhandled.length = 0;
});

describe('E2E · agency chat read receipts', () => {
  it('[E2E-01] agency sends -> single tick (read_at null), traveler reads -> operator gets read_status', async () => {
    const { agency, traveler } = await openSockets();

    // 1. Agency sends over REST. Nothing has read it yet -> read_at is null.
    const sent = await AgencyChatService.sendConversationMessage(AGENCY_USER, CONV, 'Departure is 6 AM');
    expect(sent.senderRole).toBe('AGENCY');
    expect(store[0].read_at).toBeNull();

    // 2. Traveler signals "I have read this" over the socket.
    traveler.ws.send(JSON.stringify({ type: 'read' }));

    // 3. The operator's socket receives the receipt in real time.
    const receipt = await waitFor(() =>
      agency.frames.find((f) => f.type === 'read_status')
    ) as Frame;
    expect(receipt.reader_role).toBe('CUSTOMER');
    expect(receipt.conversation_id).toBe(CONV);

    // 4. It is persisted, so a refresh still renders the double tick.
    expect(store[0].read_at).toBeInstanceOf(Date);
  });

  it('[E2E-02] a re-read does not emit a second read_status (no duplicate receipts)', async () => {
    const { traveler, agency } = await openSockets();
    await AgencyChatService.sendConversationMessage(AGENCY_USER, CONV, 'Any vegetarian options?');

    traveler.ws.send(JSON.stringify({ type: 'read' }));
    await waitFor(() => agency.frames.find((f) => f.type === 'read_status'));

    // Second signal for an already-read thread must stay silent.
    traveler.ws.send(JSON.stringify({ type: 'read' }));
    traveler.ws.send(JSON.stringify({ type: 'read' }));
    await new Promise((r) => setTimeout(r, 250));

    const receipts = agency.frames.filter((f) => f.type === 'read_status');
    expect(receipts).toHaveLength(1);
  });

  it('[E2E-03] traveler load payload reports the thread as read (BUG-1 regression)', async () => {
    // Seed an agency message the traveler has already read.
    store.push({
      message_id: 'msg_read',
      conversation_id: CONV,
      sender_id: AGENCY_USER,
      sender_role: 'AGENCY',
      message: 'Pickup is from the main gate',
      created_at: new Date(),
      read_at: new Date(),
    });
    store.push({
      message_id: 'msg_unread',
      conversation_id: CONV,
      sender_id: AGENCY_USER,
      sender_role: 'AGENCY',
      message: 'Second question',
      created_at: new Date(),
      read_at: null,
    });

    const view = await AgencyChatService.getOrCreateConversation(TRAVELER_USER, {
      host_profile_id: HOST_ID,
    });

    // The load payload MUST carry read_at, otherwise the client's
    // hasUnreadAgencyMessages() gate sees everything as unread and re-PATCHes
    // on every single load.
    const byId = new Map((view.messages as any[]).map((m) => [m.id, m]));
    expect(byId.get('msg_read').read_at).toBeInstanceOf(Date);
    expect(byId.get('msg_unread').read_at).toBeNull();

    // Replicates the client gate from agencyChatReadReceipt.js.
    const hasUnread = (view.messages as any[]).some(
      (m) => ['agency'].includes(String(m.sender).toLowerCase()) && !(m.read_at || m.readAt)
    );
    expect(hasUnread).toBe(true);
  });

  it('[E2E-04] a fully-read thread reports no unread agency messages on reload', async () => {
    store.push({
      message_id: 'msg_only',
      conversation_id: CONV,
      sender_id: AGENCY_USER,
      sender_role: 'AGENCY',
      message: 'Already answered',
      created_at: new Date(),
      read_at: new Date(),
    });

    const view = await AgencyChatService.getOrCreateConversation(TRAVELER_USER, {
      host_profile_id: HOST_ID,
    });

    // This is the assertion that was impossible before BUG-1 was fixed, and it
    // is what stops a redundant PATCH .../read on every refresh.
    const hasUnread = (view.messages as any[]).some(
      (m) => ['agency'].includes(String(m.sender).toLowerCase()) && !(m.read_at || m.readAt)
    );
    expect(hasUnread).toBe(false);
  });

  it('[E2E-05] a read frame for a thread deleted mid-session errors instead of crashing (BUG-2 regression)', async () => {
    const { traveler } = await openSockets();
    await AgencyChatService.sendConversationMessage(AGENCY_USER, CONV, 'Note: trip is full');

    // Thread is merged away / deleted while the socket is still open.
    conversationExists = false;
    traveler.ws.send(JSON.stringify({ type: 'read' }));

    // The client is told, rather than the rejection escaping.
    const err = await waitFor(() => traveler.frames.find((f) => f.type === 'error')) as Frame;
    expect(String(err.detail)).toMatch(/not found|unauthorized/i);

    // Give any would-be unhandled rejection a chance to surface.
    await new Promise((r) => setTimeout(r, 300));
    expect(unhandled).toEqual([]);

    // And the server is still serving.
    const res = await app.inject({ method: 'GET', url: '/api/notifications/unread-count' });
    expect(res.statusCode).toBe(401); // alive, just unauthenticated
  });

  it('[E2E-06] a customer cannot spoof the agency role to flip its own tick', async () => {
    const sent = await AgencyChatService.sendConversationMessage(
      TRAVELER_USER, CONV, 'spoof attempt', 'AGENCY'
    );
    expect(sent.senderRole).toBe('CUSTOMER');
    expect(store[0].sender_role).toBe('CUSTOMER');
    // Traveler-authored message keeps the thread open as an inquiry, not a reply.
    expect(conversationStatus).toBe('active');
  });

  it('[E2E-07] a self-chat sent as CUSTOMER is not filed as an operator response (BUG-4)', async () => {
    // Make the traveler also the host owner of this thread.
    hostOwnerId = TRAVELER_USER;

    const sent = await AgencyChatService.sendConversationMessage(
      TRAVELER_USER, CONV, 'chatting with myself', 'CUSTOMER'
    );
    expect(sent.senderRole).toBe('CUSTOMER');
    // Keyed on the stored role, not on `isAgency` (which is true here).
    expect(conversationStatus).toBe('active');
  });

  it('[E2E-08] a non-participant is rejected at the socket handshake', async () => {
    const { ws, frames } = await connect('user_intruder');

    // The socket must not remain usable, and must never be treated as a
    // participant. (The exact close code is not observable here: the server
    // terminates the connection during the upgrade, so the client reports a
    // generic abnormal closure rather than the 4403 application code.)
    const closed = await new Promise<boolean>((resolve) => {
      ws.addEventListener('close', () => resolve(true));
      setTimeout(() => resolve(false), 2000);
    });
    expect(closed).toBe(true);
    expect(frames.find((f) => f.type === 'connected')).toBeUndefined();
    expect(frames.length).toBe(0);
  });
});
