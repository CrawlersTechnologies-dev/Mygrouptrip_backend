import type { Prisma } from '@prisma/client';

/**
 * Anonymises a user account in place (bugs B15/B16).
 *
 * Accounts are never hard-deleted: Booking, EventBooking, AttendeeTicket,
 * HostProfile -> Tour -> Departure and Payout rows cascade from User, so a hard
 * delete wipes payment and booking history (including other customers' trips
 * with an operator). Instead we strip personal data and credentials and keep
 * every financial, booking and ticket record intact.
 *
 * Must be called inside a Prisma transaction.
 */
export async function anonymizeUserAccount(
  tx: Prisma.TransactionClient,
  user: { user_id: string; email: string | null; name: string | null },
  opts: { now?: Date; completedBy: string }
): Promise<void> {
  const now = opts.now ?? new Date();
  const anonymizedEmail = `deleted_${user.user_id}@deleted.mygrouptrip.local`;

  await tx.accountDeletionRequest.updateMany({
    where: { user_id: user.user_id, status: 'pending' },
    data: { status: 'completed', completed_at: now, completed_by: opts.completedBy },
  });

  await tx.user.update({
    where: { user_id: user.user_id },
    data: {
      name: user.name || 'Deleted User',
      email: anonymizedEmail,
      password_hash: null,
      picture: '',
      google_sub: null,
      apple_sub: null,
      phone: null,
      account_status: 'DELETED',
      deleted_at: now,
    },
  });

  await tx.userSession.deleteMany({ where: { user_id: user.user_id } });
  await tx.passwordResetToken.deleteMany({ where: { user_id: user.user_id } });
  await tx.wishlistItem.deleteMany({ where: { user_id: user.user_id } });
  await tx.location.deleteMany({ where: { user_id: user.user_id } });
  if (user.email) {
    await tx.passwordResetOtp.deleteMany({ where: { email: user.email } });
  }
  // EventBooking, Booking, PaymentOrder, PaymentTransaction, AttendeeTicket,
  // Payout and the user's HostProfile are deliberately preserved.
}
