import { prisma } from '../../shared/database/prisma.client.js';
import { deleteObject, extractR2Key, isConfigured } from '../../utils/storage.js';
import { logger } from '../../utils/logger.js';

const AVATAR_PREFIX = 'avatars/';

type Delegate = { updateMany: (args: unknown) => Promise<{ count: number }> };

// Rows that snapshot their author's avatar URL; they follow the user's current picture.
const AVATAR_COPIES = [
  { model: 'tripMember', owner: 'user_id', column: 'picture' },
  { model: 'chatMessage', owner: 'user_id', column: 'user_picture' },
  { model: 'voiceClip', owner: 'user_id', column: 'picture' },
  { model: 'galleryImage', owner: 'uploaded_by', column: 'uploaded_by_picture' },
  { model: 'tripPost', owner: 'user_id', column: 'user_picture' },
  { model: 'tripPostComment', owner: 'user_id', column: 'user_picture' },
  { model: 'eventReview', owner: 'user_id', column: 'user_pic' },
];

/** R2 key of `url` when it is an avatar object owned by `userId`; otherwise null. */
export function ownedAvatarKey(userId: string, url: string | null | undefined): string | null {
  const key = extractR2Key(url);
  return key && key.startsWith(`${AVATAR_PREFIX}${userId}/`) ? key : null;
}

/** Points every denormalized copy of the user's avatar at `picture`. */
export async function syncAvatarCopies(userId: string, picture: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    for (const copy of AVATAR_COPIES) {
      await (tx as unknown as Record<string, Delegate>)[copy.model].updateMany({
        where: { [copy.owner]: userId, NOT: { [copy.column]: picture } },
        data: { [copy.column]: picture },
      });
    }
  });
}

/**
 * After a user's picture changes: sync the copies to the new URL, then delete the
 * previous avatar object. Best-effort — a failure leaves at worst an unlinked image,
 * which the admin storage cleanup screen can remove.
 */
export async function cleanupReplacedAvatar(userId: string, oldPicture: string | null | undefined, newPicture: string): Promise<void> {
  if ((oldPicture || '') === newPicture) return;
  try {
    await syncAvatarCopies(userId, newPicture);
  } catch (err) {
    logger.warn({ err, userId }, '[AVATAR_R2] Failed to sync avatar copies; keeping old avatar object');
    return;
  }
  const oldKey = ownedAvatarKey(userId, oldPicture);
  if (!oldKey || oldKey === extractR2Key(newPicture) || !isConfigured()) return;
  await deleteObject(oldKey);
  logger.info({ userId, key: oldKey }, '[AVATAR_R2] Deleted replaced profile avatar');
}
