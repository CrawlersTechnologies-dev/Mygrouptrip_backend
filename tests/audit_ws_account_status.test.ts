import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { redisManager } from '../src/utils/redisManager.js';
import { wsAuthenticate } from '../src/websocket/wsAuth.js';
import { signAccessToken } from '../src/utils/jwt.js';

const USER_ID = 'user_ws_status_01';

function mockUser(account_status: string | null) {
  vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
    user_id: USER_ID,
    email: 'ws-status@example.test',
    name: 'Socket User',
    role: 'user',
    account_status,
    created_at: new Date(),
  } as any);
}

describe('WebSocket auth rejects restricted accounts', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    redisManager.clearMemoryCache();
    vi.spyOn(prisma.userSession, 'findFirst').mockResolvedValue(null);
  });

  it.each(['ACTIVE', null, 'active'])('accepts %s accounts', async (status) => {
    mockUser(status);
    const user = await wsAuthenticate(signAccessToken(USER_ID, 'ws-status@example.test'));
    expect(user?.user_id).toBe(USER_ID);
  });

  it.each(['SUSPENDED', 'BANNED', 'PENDING_DELETION', 'DEACTIVATED', 'DELETED', 'deleted'])(
    'rejects %s accounts',
    async (status) => {
      mockUser(status);
      expect(await wsAuthenticate(signAccessToken(USER_ID, 'ws-status@example.test'))).toBeNull();
    }
  );

  it('rejects restricted accounts on the session-token path too', async () => {
    mockUser('SUSPENDED');
    vi.spyOn(prisma.userSession, 'findFirst').mockResolvedValue({
      user_id: USER_ID,
      session_token: 'opaque-session-token',
      expires_at: new Date(Date.now() + 60_000),
    } as any);
    expect(await wsAuthenticate('opaque-session-token')).toBeNull();
  });
});
