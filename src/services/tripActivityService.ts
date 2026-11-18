import { prisma } from '../shared/database/prisma.client.js';
import { genEventId } from '../utils/ids.js';

export async function addTripActivity(
  trip_id: string,
  kind: string,
  message: string,
  user_id?: string | null,
): Promise<void> {
  await prisma.tripActivity.create({
    data: {
      activity_id: genEventId(),
      trip_id,
      kind,
      message,
      user_id: user_id ?? null,
    },
  });
}

// Alias for backward compatibility during transition
export const addEvent = addTripActivity;
