import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'net';
import { WebSocket as UndiciWebSocket } from 'undici';

import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';

const ClientWebSocket = ((globalThis as Record<string, unknown>).WebSocket ?? UndiciWebSocket) as typeof UndiciWebSocket;

const OWNER = 'user_booking_owner';
const STRANGER = 'user_booking_stranger';
const BOOKING_ID = 'bk_evt_1_user_booking_owner_general';

let app: Awaited<ReturnType<typeof buildApp>>;
let baseUrl: string;

type Outcome = { frames: Record<string, unknown>[]; closeCode: number | null };

/** Connects, then resolves once the server closes the socket or sends its initial frame. */
const connect = (token: string | null, bookingId = BOOKING_ID): Promise<Outcome> => {
  const url = `${baseUrl.replace(/^http/, 'ws')}/api/ws/bookings/${bookingId}`;
  const ws = token
    ? new ClientWebSocket(url, ['mgt_token', token])
    : new ClientWebSocket(url);
  const outcome: Outcome = { frames: [], closeCode: null };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('booking ws timed out')), 5000);
    const finish = () => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve(outcome);
    };
    ws.addEventListener('message', (event) => {
      outcome.frames.push(JSON.parse(String(event.data)));
      finish();
    });
    ws.addEventListener('close', (event) => {
      outcome.closeCode = event.code;
      finish();
    });
  });
};

beforeAll(async () => {
  try {
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  } catch (err: any) {
    if (err?.code === 'EPERM') return;
    throw err;
  }
});

afterAll(async () => {
  await app?.close();
});

beforeEach((context) => {
  if (!baseUrl) {
    context.skip();
    return;
  }
  vi.restoreAllMocks();
  vi.spyOn(prisma.user, 'findUnique').mockImplementation((async ({ where }: any) => ({
    user_id: where.user_id,
    email: `${where.user_id}@test.local`,
    name: 'Test User',
    role: 'user',
  })) as any);
  vi.spyOn(prisma.userSession, 'findFirst').mockResolvedValue(null);
  vi.spyOn(prisma.eventBooking, 'findUnique').mockImplementation((async ({ where }: any) =>
    where.booking_id === BOOKING_ID
      ? {
        booking_id: BOOKING_ID,
        user_id: OWNER,
        status: 'confirmed',
        payment_status: 'completed',
        qr_code_hash: 'qr_secret_hash_value',
      }
      : null) as any);
});

describe('Booking status WebSocket requires the booking owner (SEC-02)', () => {
  it('closes unauthenticated connections without sending booking state', async () => {
    const res = await connect(null);
    expect(res.closeCode).toBe(4401);
    expect(res.frames).toEqual([]);
  });

  it('closes connections from users who do not own the booking', async () => {
    const res = await connect(signAccessToken(STRANGER, `${STRANGER}@test.local`));
    expect(res.closeCode).toBe(4403);
    expect(JSON.stringify(res.frames)).not.toContain('qr_secret_hash_value');
  });

  it('closes unknown bookings with the same code as foreign ones', async () => {
    const res = await connect(signAccessToken(OWNER, `${OWNER}@test.local`), 'bk_does_not_exist');
    expect(res.closeCode).toBe(4403);
    expect(res.frames).toEqual([]);
  });

  it('sends the initial state, including the QR hash, to the owner', async () => {
    const res = await connect(signAccessToken(OWNER, `${OWNER}@test.local`));
    expect(res.frames[0]).toMatchObject({
      type: 'INITIAL_STATE',
      booking_id: BOOKING_ID,
      qr_code_hash: 'qr_secret_hash_value',
    });
  });
});
