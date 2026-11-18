import { z } from 'zod';
import { httpError } from '../../utils/httpError.js';
import { TRAVELER_GENDERS } from '../../utils/roles.js';
const traveler = z.object({
  name: z.string().trim().min(2).max(120), age: z.number().int().min(0).max(120),
  gender: z.enum(TRAVELER_GENDERS), phone: z.string().trim().max(24).optional(),
  email: z.union([z.literal(''), z.string().email().max(254)]).optional(),
}).strict();
export type TravelerDetails = z.infer<typeof traveler>;
export function validateTravelers(value: unknown, count: number): TravelerDetails[] | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = z.array(traveler).length(count).safeParse(value);
  if (!parsed.success) throw httpError(400, 'Enter a full name, valid age and gender for every traveler. The traveler count must match your seats.');
  const lead = parsed.data[0];
  if (!lead?.email || !lead.phone || !/^\+?[\d\s()-]{7,24}$/.test(lead.phone) || lead.phone.replace(/\D/g, '').length < 7) {
    throw httpError(400, 'Enter a valid email address and mobile number for the primary traveler.');
  }
  return parsed.data;
}
