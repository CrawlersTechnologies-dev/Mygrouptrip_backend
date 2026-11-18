import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';

export async function isApprovedTripMember(trip_id: string, user_id: string): Promise<boolean> {
  const m = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id, user_id } },
    select: { request_status: true },
  });
  return m?.request_status === 'approved';
}

/**
 * Shared privacy gate for Stories posts. Public posts are visible to any
 * authenticated user; private posts only to approved members of the owning trip.
 */
export async function assertCanView(
  post: { privacy: string; trip_id: string | null },
  user_id: string,
): Promise<void> {
  if (post.privacy !== 'private') return;
  if (!post.trip_id) throw httpError(403, 'Not authorised');
  if (!(await isApprovedTripMember(post.trip_id, user_id))) throw httpError(403, 'Not authorised');
}

export async function currentUserTripIds(user_id: string): Promise<string[]> {
  const rows = await prisma.tripMember.findMany({
    where: { user_id, request_status: 'approved' },
    select: { trip_id: true },
  });
  return rows.map((r) => r.trip_id);
}
