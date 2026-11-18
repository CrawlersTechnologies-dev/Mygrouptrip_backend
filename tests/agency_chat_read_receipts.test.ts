import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted: replaces the real pub/sub module (and its Redis connections) so we
// can assert on broadcast behaviour without a live Redis.
vi.mock('../src/websocket/redisPubSub.js', () => ({
  publishWsEvent: vi.fn().mockResolvedValue(undefined),
}));

import { AgencyChatService } from '../src/modules/agency/agency-chat.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { publishWsEvent } from '../src/websocket/redisPubSub.js';

/**
 * Read-receipt contract for agency chat.
 *
 * Pins the behaviour the double-tick UI depends on:
 *  - `read_at` is only ever stamped on the OTHER party's messages, so a user's
 *    own messages are never falsely marked read by their own read event.
 *  - A `read_status` event is broadcast exactly once per real state change, so
 *    the operator's socket receives a single receipt (no duplicate broadcasts).
 *  - Re-marking an already-read thread is a no-op with no broadcast.
 *  - A pub/sub failure must not fail the read: persistence is the contract and
 *    the operator's REST poll remains the reconciliation path.
 */
describe('Agency chat read receipts', () => {
  const CONV = 'conv_read_1';
  const AGENCY_USER = 'user_agency_1';
  const TRAVELER_USER = 'user_traveler_1';

  let updateMany: ReturnType<typeof vi.fn>;
  let findUnique: ReturnType<typeof vi.fn>;

  const conversation = {
    conversation_id: CONV,
    customer_id: TRAVELER_USER,
    host_profile: { user_id: AGENCY_USER, host_id: null },
  };

  const strangerConversation = {
    conversation_id: CONV,
    customer_id: 'user_someone_else',
    host_profile: { user_id: 'user_agency_x', host_id: null },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    updateMany = vi.fn().mockResolvedValue({ count: 0 });
    findUnique = vi.fn().mockResolvedValue(conversation);
    prisma.agencyConversationMessage.updateMany = updateMany as any;
    prisma.agencyConversation.findUnique = findUnique as any;
    (publishWsEvent as any).mockResolvedValue(undefined);
  });

  it('[RCP-01] traveler reading the thread stamps read_at on agency messages only', async () => {
    findUnique.mockResolvedValue(conversation);
    updateMany.mockResolvedValue({ count: 2 });

    await AgencyChatService.markConversationAsRead(TRAVELER_USER, CONV);

    expect(updateMany).toHaveBeenCalledTimes(1);
    const arg = updateMany.mock.calls[0][0];
    // `sender_id: { not: me }` is what keeps a user's OWN messages untouched.
    expect(arg.where.sender_id).toEqual({ not: TRAVELER_USER });
    expect(arg.where.conversation_id).toBe(CONV);
    // Only rows still awaiting a receipt are touched.
    expect(arg.where.read_at).toBeNull();
    expect(arg.data.read_at).toBeInstanceOf(Date);
  });

  it('[RCP-02] broadcasts read_status with reader role when rows actually flipped', async () => {
    findUnique.mockResolvedValue(conversation);
    updateMany.mockResolvedValue({ count: 3 });

    await AgencyChatService.markConversationAsRead(TRAVELER_USER, CONV);

    const calls = vi.mocked(publishWsEvent).mock.calls;
    expect(calls).toHaveLength(1);
    const [target, id, payload] = calls[0];
    expect(target).toBe('agency_chat');
    expect(id).toBe(CONV);
    expect(payload).toMatchObject({
      type: 'read_status',
      conversation_id: CONV,
      reader_id: TRAVELER_USER,
      reader_role: 'CUSTOMER',
    });
    expect(typeof (payload as any).read_at).toBe('string');
  });

  it('[RCP-03] agency reading the thread reports reader_role AGENCY', async () => {
    findUnique.mockResolvedValue(conversation);
    updateMany.mockResolvedValue({ count: 1 });

    await AgencyChatService.markConversationAsRead(AGENCY_USER, CONV);

    const calls = vi.mocked(publishWsEvent).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][2]).toMatchObject({ reader_role: 'AGENCY', reader_id: AGENCY_USER });
  });

  it('[RCP-04] re-marking an already-read thread broadcasts nothing (no duplicate read_status)', async () => {
    findUnique.mockResolvedValue(conversation);
    updateMany.mockResolvedValue({ count: 0 });

    await AgencyChatService.markConversationAsRead(TRAVELER_USER, CONV);

    // The DB write still runs (it is idempotent), but the other party is not
    // woken up for a state change that did not happen.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(vi.mocked(publishWsEvent)).not.toHaveBeenCalled();
  });

  it('[RCP-05] repeated reads emit at most one broadcast per state change', async () => {
    findUnique.mockResolvedValue(conversation);
    // First call flips a row; the follow-up (e.g. the 8s poll) finds nothing.
    updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });

    await AgencyChatService.markConversationAsRead(TRAVELER_USER, CONV);
    await AgencyChatService.markConversationAsRead(TRAVELER_USER, CONV);

    expect(vi.mocked(publishWsEvent)).toHaveBeenCalledTimes(1);
  });

  it('[RCP-06] persists the receipt even when the websocket publish fails', async () => {
    findUnique.mockResolvedValue(conversation);
    updateMany.mockResolvedValue({ count: 1 });
    (publishWsEvent as any).mockRejectedValueOnce(new Error('redis down'));

    // Must not reject: the operator still reconciles via the REST poll.
    await expect(AgencyChatService.markConversationAsRead(TRAVELER_USER, CONV)).resolves.toEqual({
      success: true,
    });
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('[RCP-07] refuses to mark a thread the caller is not part of', async () => {
    findUnique.mockResolvedValue(strangerConversation);

    await expect(AgencyChatService.markConversationAsRead('user_intruder', CONV)).rejects.toThrow(
      /unauthorized/i
    );
    // Nothing persisted and nothing broadcast for a non-participant.
    expect(updateMany).not.toHaveBeenCalled();
    expect(vi.mocked(publishWsEvent)).not.toHaveBeenCalled();
  });
});
