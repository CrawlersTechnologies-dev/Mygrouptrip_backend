import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { PollIn, VoteIn, CloseIn } from './polls.schema.js';
import * as ps from './polls.service.js';
import { assertApprovedTripAccess } from '../../utils/tripAccess.js';

async function verifyMember(trip_id: string, user_id: string): Promise<string> {
  const trip = await assertApprovedTripAccess(trip_id, user_id);
  return trip.trip_id;
}

export async function listPollsHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  return ps.listPolls(resolvedTripId);
}

export async function createPollHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = PollIn.parse(request.body);
  const [result, err] = await ps.createPoll(resolvedTripId, data, user);
  if (err || !result) throw httpError(400, err ?? 'Invalid poll');
  return result;
}

export async function getPollHandler(request: FastifyRequest) {
  const { trip_id, poll_id } = request.params as { trip_id: string; poll_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  const poll = await ps.getPoll(poll_id);
  if (!poll || poll.trip_id !== resolvedTripId) throw httpError(404, 'Poll not found');
  return poll;
}

export async function voteHandler(request: FastifyRequest) {
  const { trip_id, poll_id } = request.params as { trip_id: string; poll_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = VoteIn.parse(request.body);
  const [result, err] = await ps.vote(resolvedTripId, poll_id, data.option_id, user);
  if (err || !result) {
    const low = (err ?? '').toLowerCase();
    throw httpError(low.includes('closed') || low.includes('invalid') ? 400 : 404, err ?? 'Poll not found');
  }
  return result;
}

export async function closePollHandler(request: FastifyRequest) {
  const { trip_id, poll_id } = request.params as { trip_id: string; poll_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = CloseIn.parse(request.body);
  const [result, err] = await ps.closePoll(resolvedTripId, poll_id, user, data.finalize_option_id ?? null);
  if (err || !result) {
    const low = (err ?? '').toLowerCase();
    const status = low.includes('leader') ? 403 : low.includes('not found') ? 404 : 400;
    throw httpError(status, err ?? 'Poll not found');
  }
  return result;
}

export async function deletePollHandler(request: FastifyRequest) {
  const { trip_id, poll_id } = request.params as { trip_id: string; poll_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const [result, err] = await ps.deletePoll(resolvedTripId, poll_id, user);
  if (err || !result) {
    const low = (err ?? '').toLowerCase();
    throw httpError(low.includes('creator') || low.includes('leader') ? 403 : 404, err ?? 'Poll not found');
  }
  return result;
}
