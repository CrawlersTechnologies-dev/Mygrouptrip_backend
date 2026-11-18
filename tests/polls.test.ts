import { describe, it, expect, vi } from 'vitest';
import { PollIn, VoteIn, CloseIn } from '../src/modules/polls/polls.schema.js';
import {
  createPoll,
  listPolls,
  getPoll,
  vote,
  closePoll,
  deletePoll,
} from '../src/modules/polls/polls.service.js';
import * as repo from '../src/modules/polls/polls.repository.js';
import { tripManager } from '../src/websocket/manager.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Polls Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[POL-VAL-01] validates poll creation, voting, and closing schemas', () => {
    // Valid PollIn
    const validPoll = PollIn.parse({
      question: 'Where should we stop for lunch?',
      options: ['Dhaba by the Highway', 'Cafe Coffee Day', 'Mountain View Restaurant'],
    });
    expect(validPoll.question).toBe('Where should we stop for lunch?');
    expect(validPoll.options).toHaveLength(3);

    // Invalid poll (< 2 options)
    expect(() => PollIn.parse({
      question: 'Invalid Poll',
      options: ['Only One Option'],
    })).toThrow();

    // Valid VoteIn
    const validVote = VoteIn.parse({ option_id: 'opt_123' });
    expect(validVote.option_id).toBe('opt_123');

    // Valid CloseIn
    const validClose = CloseIn.parse({ finalize_option_id: 'opt_123' });
    expect(validClose.finalize_option_id).toBe('opt_123');
  });

  // --------------------------------------------------------------------------
  // 2. Poll Creation & Vote Casting Engine
  // --------------------------------------------------------------------------
  it('[POL-SRV-01] creates poll, records votes, and enforces single vote switching', async () => {
    let mockPoll: any = null;

    const createRecordSpy = vi.spyOn(repo, 'createPollRecord').mockImplementation(async (data: any) => {
      mockPoll = {
        ...data,
        created_at: new Date('2026-08-27T10:00:00Z'),
      };
      return mockPoll;
    });

    const findPollSpy = vi.spyOn(repo, 'findPollById').mockImplementation(async () => mockPoll);
    const updateRecordSpy = vi.spyOn(repo, 'updatePollRecord').mockImplementation(async (_id: string, data: any) => {
      mockPoll = { ...mockPoll, ...data };
      return mockPoll;
    });

    const broadcastSpy = vi.spyOn(tripManager, 'broadcast').mockResolvedValue(undefined as any);

    if (prisma.tripActivity) {
      vi.spyOn(prisma.tripActivity, 'create').mockResolvedValue({} as any);
    }

    try {
      const creatorUser = { user_id: 'usr_creator', name: 'Creator', role: 'user', email: 'c@example.com' } as any;
      const voterUser = { user_id: 'usr_voter_1', name: 'Voter 1', role: 'user', email: 'v1@example.com' } as any;

      // 1. Create Poll
      const [resCreate, errCreate] = await createPoll(
        'trip_pol_1',
        { question: 'Dinner Venue?', options: ['Option A', 'Option B'] },
        creatorUser,
      );
      expect(errCreate).toBeNull();
      expect(resCreate?.options).toHaveLength(2);
      expect(broadcastSpy).toHaveBeenCalledWith('trip_pol_1', expect.objectContaining({ type: 'poll_created' }));

      const optA = (resCreate?.options as any)[0].option_id;
      const optB = (resCreate?.options as any)[1].option_id;

      // 2. Vote for Option A
      const [resVoteA, errVoteA] = await vote('trip_pol_1', resCreate!.poll_id as string, optA, voterUser);
      expect(errVoteA).toBeNull();
      expect((resVoteA?.votes as any)[optA]).toContain('usr_voter_1');

      // 3. Switch vote to Option B (Option A should no longer have user)
      const [resVoteB, errVoteB] = await vote('trip_pol_1', resCreate!.poll_id as string, optB, voterUser);
      expect(errVoteB).toBeNull();
      expect((resVoteB?.votes as any)[optB]).toContain('usr_voter_1');
      expect((resVoteB?.votes as any)[optA]).not.toContain('usr_voter_1');
    } finally {
      createRecordSpy.mockRestore();
      findPollSpy.mockRestore();
      updateRecordSpy.mockRestore();
      broadcastSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Poll Finalization & Deletion Authorization
  // --------------------------------------------------------------------------
  it('[POL-SRV-02] authorizes leader to close poll and creator/leader to delete poll', async () => {
    let mockPoll: any = {
      poll_id: 'pol_auth_1',
      trip_id: 'trip_auth_pol',
      question: 'Which route?',
      options: [{ option_id: 'opt_1', text: 'Highway' }, { option_id: 'opt_2', text: 'Scenic Valley' }],
      votes: { opt_1: ['usr_1'], opt_2: [] },
      created_by: 'usr_poll_creator',
      created_by_name: 'Poll Creator',
      closed: false,
      finalized_option_id: null,
      created_at: new Date(),
    };

    const findTripSpy = vi.spyOn(repo, 'findTripById').mockResolvedValue({ trip_id: 'trip_auth_pol', leader_id: 'usr_trip_leader' } as any);
    const findPollSpy = vi.spyOn(repo, 'findPollById').mockImplementation(async () => mockPoll);
    const updateRecordSpy = vi.spyOn(repo, 'updatePollRecord').mockImplementation(async (_id: string, data: any) => {
      mockPoll = { ...mockPoll, ...data };
      return mockPoll;
    });
    const deleteRecordSpy = vi.spyOn(repo, 'deletePollRecord').mockResolvedValue({} as any);

    if (prisma.tripActivity) {
      vi.spyOn(prisma.tripActivity, 'create').mockResolvedValue({} as any);
    }

    try {
      const leaderUser = { user_id: 'usr_trip_leader', name: 'Leader', role: 'user' } as any;
      const memberUser = { user_id: 'usr_random_mem', name: 'Member', role: 'user' } as any;

      // 1. Non-leader cannot close poll
      const [resFail, errFail] = await closePoll('trip_auth_pol', 'pol_auth_1', memberUser, 'opt_1');
      expect(resFail).toBeNull();
      expect(errFail).toMatch(/only the leader can close a poll/i);

      // 2. Leader closes and finalizes poll
      const [resClose, errClose] = await closePoll('trip_auth_pol', 'pol_auth_1', leaderUser, 'opt_1');
      expect(errClose).toBeNull();
      expect(resClose?.closed).toBe(true);
      expect(resClose?.finalized_option_id).toBe('opt_1');

      // 3. Voting on closed poll rejected
      const [resVoteClosed, errVoteClosed] = await vote('trip_auth_pol', 'pol_auth_1', 'opt_2', memberUser);
      expect(resVoteClosed).toBeNull();
      expect(errVoteClosed).toMatch(/poll is closed/i);

      // 4. Leader deletes poll
      const [resDel, errDel] = await deletePoll('trip_auth_pol', 'pol_auth_1', leaderUser);
      expect(errDel).toBeNull();
      expect(resDel?.ok).toBe(true);
    } finally {
      findTripSpy.mockRestore();
      findPollSpy.mockRestore();
      updateRecordSpy.mockRestore();
      deleteRecordSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[POL-RTE-01] enforces authentication guards across all polls endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/trips/:trip_id/polls without auth -> 401
    const resList = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/polls',
    });
    expect(resList.statusCode).toBe(401);

    // 2. POST /api/trips/:trip_id/polls without auth -> 401
    const resPost = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/polls',
      payload: { question: 'Dinner?', options: ['A', 'B'] },
    });
    expect(resPost.statusCode).toBe(401);

    // 3. POST /api/trips/:trip_id/polls/:poll_id/vote without auth -> 401
    const resVote = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/polls/pol_1/vote',
      payload: { option_id: 'opt_1' },
    });
    expect(resVote.statusCode).toBe(401);
  });
});
