import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { prisma } from '../../shared/database/prisma.client.js';
import { validateEmailAddress } from '../../validators/email.validator.js';
import { httpError } from '../../utils/httpError.js';

/** Authenticated onboarding checks exclude the applicant's own login identities. */
export async function assertOperatorContactsAvailable(
  userId: string,
  contacts: { email?: string; phone?: string },
) {
  const alternatives: Record<string, unknown>[] = [];
  const businessAlternatives: Record<string, unknown>[] = [];
  if (contacts.email?.trim()) {
    const check = validateEmailAddress(contacts.email.trim());
    if (!check.valid) throw httpError(400, check.error || 'Please enter a valid email address.');
    const email = (check.normalized || contacts.email).trim().toLowerCase();
    alternatives.push({ email: { equals: email, mode: 'insensitive' } });
    businessAlternatives.push({ contact_email: { equals: email, mode: 'insensitive' } });
  }
  if (contacts.phone?.trim()) {
    const parsed = parsePhoneNumberFromString(contacts.phone.trim(), 'IN');
    if (!parsed?.isValid()) throw httpError(400, 'Please enter a valid mobile number for the selected country.');
    const variants = [parsed.number, parsed.number.slice(1)];
    if (parsed.country === 'IN') variants.push(parsed.nationalNumber, `0${parsed.nationalNumber}`);
    alternatives.push({ phone: { in: variants } });
    businessAlternatives.push({ contact_phone: { in: variants } });
  }
  if (!alternatives.length) throw httpError(400, 'Please enter an email address or mobile number to verify.');
  const account = await prisma.user.findFirst({
    where: { user_id: { not: userId }, OR: alternatives }, select: { user_id: true },
  });
  const business = await prisma.hostProfile.findFirst({
    where: { user_id: { not: userId }, OR: businessAlternatives }, select: { host_id: true },
  });
  if (account || business) {
    throw httpError(409, 'This email address or mobile number is already linked to another account. Please use different contact details or sign in to that account.');
  }
}
