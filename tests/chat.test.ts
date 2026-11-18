import { describe, it, expect, vi } from 'vitest';
import { ChatMessageIn } from '../src/modules/chat/chat.schema.js';
import { EditChatRequest } from '../src/validators/schemas.js';
import {
  saveAndBroadcastChat,
  listChatMessages,
  editChatMessage,
  deleteChatMessage,
} from '../src/modules/chat/chat.service.js';
import { wsAuthenticate } from '../src/websocket/wsAuth.js';
import { RoomManager, UserChannelManager } from '../src/websocket/manager.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Chat & WebSocket Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[CHT-VAL-01] validates chat message input schema with replies and media fields', () => {
    // Valid text message with reply
    const validMsg = ChatMessageIn.parse({
      text: 'Hey everyone, what time are we meeting tomorrow?',
      reply_to_id: 'msg_prev_10',
      reply_to_text: 'See you at the trailhead at 6 AM',
      reply_to_user_name: 'Ananya',
    });
    expect(validMsg.text).toBe('Hey everyone, what time are we meeting tomorrow?');
    expect(validMsg.reply_to_id).toBe('msg_prev_10');

    // Valid edit request
    const validEdit = EditChatRequest.parse({
      text: 'Corrected meeting time: 6:30 AM',
    });
    expect(validEdit.text).toBe('Corrected meeting time: 6:30 AM');

    // Invalid non-string edit request rejected
    expect(() => EditChatRequest.parse({ text: 12345 as any })).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. Chat Persistence & Retrieval Services
  // --------------------------------------------------------------------------
  it('[CHT-SRV-01] creates, lists, and paginates trip chat messages', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origChatCreate = prisma.chatMessage.create;
    const origChatFindMany = prisma.chatMessage.findMany;

    const savedMessages: any[] = [];

    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_chat_1',
      name: 'Coorg Coffee Trail',
    })) as any;

    prisma.chatMessage.create = (async ({ data }: any) => {
      const msg = {
        msg_id: data.msg_id || 'msg_001',
        trip_id: data.trip_id,
        user_id: data.user_id,
        user_name: data.user_name,
        user_picture: data.user_picture,
        text: data.text,
        image: data.image,
        image_key: data.image_key,
        voice_id: data.voice_id,
        audio_url: data.audio_url,
        audio_key: data.audio_key,
        audio_mime: data.audio_mime,
        audio_duration_ms: data.audio_duration_ms,
        reply_to_id: data.reply_to_id,
        reply_to_text: data.reply_to_text,
        reply_to_user_name: data.reply_to_user_name,
        deleted: false,
        edited: false,
        created_at: new Date('2026-08-27T10:00:00Z'),
        updated_at: new Date('2026-08-27T10:00:00Z'),
      };
      savedMessages.push(msg);
      return msg;
    }) as any;

    prisma.chatMessage.findMany = (async () => [
      {
        msg_id: 'msg_001',
        trip_id: 'trip_chat_1',
        user_id: 'usr_author_1',
        user_name: 'Kavita',
        user_picture: '',
        text: 'Starting our engine now!',
        image: null,
        voice_id: null,
        audio_url: null,
        audio_mime: null,
        audio_duration_ms: null,
        reply_to_id: null,
        reply_to_text: null,
        reply_to_user_name: null,
        deleted: false,
        edited: false,
        created_at: new Date('2026-08-27T10:00:00Z'),
        updated_at: new Date('2026-08-27T10:00:00Z'),
      },
    ]) as any;

    try {
      const authorUser = {
        user_id: 'usr_author_1',
        name: 'Kavita',
        role: 'user',
        email: 'kavita@example.com',
      } as any;

      // 1. Save and broadcast message
      const saved = await saveAndBroadcastChat(
        'trip_chat_1',
        authorUser,
        'Starting our engine now!',
        null,
      );
      expect(saved).toBeDefined();
      expect(saved.text).toBe('Starting our engine now!');
      expect(saved.user_name).toBe('Kavita');

      // 2. List chat messages
      const messages = await listChatMessages('trip_chat_1', 25);
      expect(messages).toBeDefined();
      expect(messages.length).toBe(1);
      expect(messages[0].text).toBe('Starting our engine now!');
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.chatMessage.create = origChatCreate;
      prisma.chatMessage.findMany = origChatFindMany;
    }
  });

  // --------------------------------------------------------------------------
  // 3. Chat Edit & Soft Deletion Authorization
  // --------------------------------------------------------------------------
  it('[CHT-AUTH-01] authorizes message editing and soft-deletion based on authorship and roles', async () => {
    const origChatFindFirst = prisma.chatMessage.findFirst;
    const origChatUpdate = prisma.chatMessage.update;

    let mockMessage: any = {
      msg_id: 'msg_edit_1',
      trip_id: 'trip_auth_chat',
      user_id: 'usr_original_author',
      user_name: 'Author',
      user_picture: '',
      text: 'Original message text',
      deleted: false,
      edited: false,
      created_at: new Date(),
      updated_at: new Date(),
    };

    prisma.chatMessage.findFirst = (async ({ where }: any) => {
      if (where.msg_id === 'msg_edit_1') return mockMessage;
      return null;
    }) as any;

    prisma.chatMessage.update = (async ({ data }: any) => {
      mockMessage = { ...mockMessage, ...data };
      return mockMessage;
    }) as any;

    try {
      // 1. Non-author cannot edit message
      await expect(
        editChatMessage('trip_auth_chat', 'msg_edit_1', 'usr_imposter', 'Tampered text')
      ).rejects.toThrow(/you can edit only your own message/i);

      // 2. Author successfully edits message
      const edited = await editChatMessage(
        'trip_auth_chat',
        'msg_edit_1',
        'usr_original_author',
        'Updated text by author',
      );
      expect(edited.text).toBe('Updated text by author');
      expect(edited.edited).toBe(true);

      // 3. Author can delete own message (soft delete)
      const deletedRes = await deleteChatMessage(
        'trip_auth_chat',
        'msg_edit_1',
        'usr_original_author',
      );
      expect(deletedRes.success).toBe(true);
      expect(mockMessage.deleted).toBe(true);
      expect(mockMessage.text).toBe('');
    } finally {
      prisma.chatMessage.findFirst = origChatFindFirst;
      prisma.chatMessage.update = origChatUpdate;
    }
  });

  // --------------------------------------------------------------------------
  // 4. WebSocket Authentication & Room Fanout Manager
  // --------------------------------------------------------------------------
  it('[WS-MGR-01] authenticates WebSocket connections and manages room fanout', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    const origUserSessionFindUnique = prisma.userSession.findUnique;

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id === 'usr_ws_1') {
        return {
          user_id: 'usr_ws_1',
          email: 'wsuser@example.com',
          name: 'WS Traveler',
          role: 'user',
          created_at: new Date('2026-01-01T00:00:00Z'),
        };
      }
      return null;
    }) as any;

    prisma.userSession.findUnique = (async () => null) as any;

    try {
      // 1. Authenticate WS token
      const token = signAccessToken('usr_ws_1', 'wsuser@example.com');
      const authUser = await wsAuthenticate(token);
      expect(authUser).not.toBeNull();
      expect(authUser?.user_id).toBe('usr_ws_1');
      expect(authUser?.email).toBe('wsuser@example.com');

      // Invalid token returns null
      const invalidAuth = await wsAuthenticate('invalid.token.here');
      expect(invalidAuth).toBeNull();

      // 2. RoomManager Fanout
      const roomMgr = new RoomManager();
      const mockWs1 = { send: vi.fn() } as any;
      const mockWs2 = { send: vi.fn() } as any;

      roomMgr.add('trip_100', mockWs1);
      roomMgr.add('trip_100', mockWs2);

      await roomMgr.broadcast('trip_100', { type: 'chat_message', text: 'Hello Trip!' });
      expect(mockWs1.send).toHaveBeenCalledTimes(1);
      expect(mockWs2.send).toHaveBeenCalledTimes(1);

      roomMgr.remove('trip_100', mockWs1);
      expect(roomMgr.rooms.get('trip_100')?.size).toBe(1);

      // 3. UserChannelManager
      const userMgr = new UserChannelManager();
      userMgr.add('usr_ws_1', mockWs1);
      await userMgr.sendToUser('usr_ws_1', { type: 'notification', count: 1 });
      expect(mockWs1.send).toHaveBeenCalledTimes(2);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.userSession.findUnique = origUserSessionFindUnique;
    }
  });

  // --------------------------------------------------------------------------
  // 5. Fastify HTTP Chat Route Guards
  // --------------------------------------------------------------------------
  it('[CHT-RTE-01] enforces authentication guards on chat endpoints', async () => {
    const app = await buildApp();

    // 1. POST /api/trips/:trip_id/chat without auth -> 401
    const resPost = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/chat',
      payload: { text: 'Hello' },
    });
    expect(resPost.statusCode).toBe(401);

    // 2. GET /api/trips/:trip_id/chat without auth -> 401
    const resGet = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/chat',
    });
    expect(resGet.statusCode).toBe(401);
  });
});
