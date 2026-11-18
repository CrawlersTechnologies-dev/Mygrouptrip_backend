import { addTripActivity } from '../../services/tripActivityService.js';
import { genPollId, genOptionId } from '../../utils/ids.js';
import { tripManager } from '../../websocket/manager.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import type { Res, PollInput } from './polls.types.js';
import * as repo from './polls.repository.js';

async function broadcast(trip_id: string, event: string, data: Record<string, unknown>): Promise<void> {
  try {
    await tripManager.broadcast(trip_id, { type: event, data });
  } catch {
    /* ignore */
  }
}

async function isLeader(trip_id: string, user_id: string): Promise<boolean> {
  const trip = await repo.findTripById(trip_id);
  return Boolean(trip && trip.leader_id === user_id);
}

function serialize(p: {
  poll_id: string;
  trip_id: string;
  question: string;
  options: unknown;
  votes: unknown;
  created_by: string;
  created_by_name: string | null;
  closed: boolean;
  finalized_option_id: string | null;
  created_at: Date;
}): Record<string, unknown> {
  return {
    poll_id: p.poll_id,
    trip_id: p.trip_id,
    question: p.question,
    options: p.options as Array<{ option_id: string; text: string }>,
    votes: p.votes as Record<string, string[]>,
    created_by: p.created_by,
    created_by_name: p.created_by_name,
    closed: p.closed,
    finalized_option_id: p.finalized_option_id,
    created_at: p.created_at.toISOString(),
  };
}

export async function createPoll(
  trip_id: string,
  data: PollInput,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const q = (data.question ?? '').trim();
  if (!q) return [null, 'Question is required'];
  const raw = Array.isArray(data.options) ? data.options : [];
  if (raw.length < 2) return [null, 'At least 2 options are required'];
  const options: Array<{ option_id: string; text: string }> = [];
  for (const t of raw.slice(0, 10)) {
    const text = (t ?? '').trim();
    if (!text) continue;
    options.push({ option_id: genOptionId(), text });
  }
  if (options.length < 2) return [null, 'At least 2 non-empty options are required'];
  const votes: Record<string, string[]> = {};
  for (const o of options) votes[o.option_id] = [];
  const created = await repo.createPollRecord({
    poll_id: genPollId(),
    trip_id,
    question: q,
    options,
    votes,
    created_by: user.user_id,
    created_by_name: user.name,
    closed: false,
    finalized_option_id: null,
  });
  await addTripActivity(trip_id, 'poll_created', `${user.name} started a poll: ${q}`, user.user_id);
  const payload = serialize(created);
  await broadcast(trip_id, 'poll_created', payload);
  return [payload, null];
}

export async function listPolls(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const rows = await repo.findTripPolls(trip_id);
  return rows.map(serialize);
}

export async function getPoll(poll_id: string): Promise<Record<string, unknown> | null> {
  const p = await repo.findPollById(poll_id);
  return p ? serialize(p) : null;
}

export async function vote(
  trip_id: string,
  poll_id: string,
  option_id: string,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const poll = await repo.findPollById(poll_id);
  if (!poll || poll.trip_id !== trip_id) return [null, 'Poll not found'];
  if (poll.closed) return [null, 'Poll is closed'];
  const options = poll.options as Array<{ option_id: string; text: string }>;
  const valid = options.map((o) => o.option_id);
  if (!valid.includes(option_id)) return [null, 'Invalid option'];
  const votes = poll.votes as Record<string, string[]>;
  const nextVotes: Record<string, string[]> = {};
  for (const oid of valid) {
    nextVotes[oid] = (votes[oid] ?? []).filter((uid) => uid !== user.user_id);
  }
  if (!nextVotes[option_id].includes(user.user_id)) nextVotes[option_id].push(user.user_id);
  const updated = await repo.updatePollRecord(poll_id, { votes: nextVotes });
  const payload = serialize(updated);
  await broadcast(trip_id, 'poll_vote', payload);
  return [payload, null];
}

export async function closePoll(
  trip_id: string,
  poll_id: string,
  user: AuthenticatedUser,
  finalize_option_id: string | null | undefined,
): Promise<Res<Record<string, unknown>>> {
  if (!(await isLeader(trip_id, user.user_id))) return [null, 'Only the leader can close a poll'];
  const poll = await repo.findPollById(poll_id);
  if (!poll || poll.trip_id !== trip_id) return [null, 'Poll not found'];
  const options = poll.options as Array<{ option_id: string; text: string }>;
  const data: { closed: boolean; finalized_option_id?: string } = { closed: true };
  if (finalize_option_id) {
    if (!options.some((o) => o.option_id === finalize_option_id)) return [null, 'Invalid finalize option'];
    data.finalized_option_id = finalize_option_id;
  }
  const updated = await repo.updatePollRecord(poll_id, data);
  await addTripActivity(trip_id, 'poll_closed', `${user.name} finalized the poll`, user.user_id);
  const payload = serialize(updated);
  await broadcast(trip_id, 'poll_updated', payload);
  return [payload, null];
}

export async function deletePoll(trip_id: string, poll_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const poll = await repo.findPollById(poll_id);
  if (!poll || poll.trip_id !== trip_id) return [null, 'Poll not found'];
  if (poll.created_by !== user.user_id && !(await isLeader(trip_id, user.user_id))) {
    return [null, 'Only the creator or leader can delete this poll'];
  }
  await repo.deletePollRecord(poll_id);
  await broadcast(trip_id, 'poll_deleted', { poll_id });
  return [{ ok: true }, null];
}
