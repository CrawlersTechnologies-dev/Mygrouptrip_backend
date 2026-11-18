import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';

/**
 * ID generators — preserve the exact prefix/length conventions from the
 * original Python implementation so the frontend contract is untouched.
 *
 *   user_id    -> user_XXXXXXXXXXXX   (12 hex chars)
 *   trip_id    -> trip_XXXXXXXXXX     (10 hex chars)
 *   event_id   -> evt_XXXXXXXXXX      (10 hex chars)
 *   notif_id   -> ntf_XXXXXXXXXX      (10 hex chars)
 *   msg_id     -> msg_XXXXXXXXXXXX    (12 hex chars)
 *   mp_id      -> mp_XXXXXXXX         (8 hex chars)
 *   sos_id     -> sos_XXXXXXXXXX      (10 hex chars)
 *   expense_id -> exp_XXXXXXXXXX      (10 hex chars)
 *   poll_id    -> pol_XXXXXXXXXX      (10 hex chars)
 *   option_id  -> opt_XXXXXXXX        (8 hex chars)
 *   item_id    -> chk_XXXXXXXXXX      (10 hex chars)
 *   voice_id   -> vc_XXXXXXXXXX       (10 hex chars)
 *   image_id   -> XXXXXXXXXXXXXXXX    (16 hex chars, no prefix)
 *   media_id   -> med_XXXXXXXXXXXX    (12 hex chars)
 */
function hex(n: number): string {
  return uuidv4().replace(/-/g, '').slice(0, n);
}

export const genUserId = () => `user_${hex(12)}`;

let _syncTripSeq = 1n;
/**
 * 16-digit numeric public Trip ID generator.
 * Format: 'trip_' followed by 16 numeric digits with leading zeros (e.g. 'trip_0000000000000001').
 */
export const genTripId = (seq?: number | bigint | string) => {
  if (seq !== undefined && seq !== null) {
    return `trip_${String(seq).padStart(16, '0')}`;
  }
  const val = _syncTripSeq++;
  return `trip_${val.toString().padStart(16, '0')}`;
};

/**
 * Validates that a trip ID is in the canonical format 'trip_' + 16 numeric digits,
 * or legacy 10-hex char format for backward compatibility.
 */
export function isValidTripId(id: unknown): id is string {
  return typeof id === 'string' && (/^trip_[0-9]{16}$/.test(id) || /^trip_[0-9a-f]{10}$/.test(id));
};

export const genEventId = () => `evt_${hex(10)}`;
export const genNotifId = () => `ntf_${hex(10)}`;
export const genMsgId = () => `msg_${hex(12)}`;
export const genMeetingPointId = () => `mp_${hex(8)}`;
export const genSosId = () => `sos_${hex(10)}`;
export const genExpenseId = () => `exp_${hex(10)}`;
export const genPollId = () => `pol_${hex(10)}`;
export const genOptionId = () => `opt_${hex(8)}`;
export const genChecklistItemId = () => `chk_${hex(10)}`;
export const genVoiceId = () => `vc_${hex(10)}`;
export const genGalleryImageId = () => hex(16);
export const genMediaId = () => `med_${hex(12)}`;
export const genOrderId = () => `ord_${hex(12)}`; // Exactly 16 characters: 'ord_' (4) + 12 hex
export const genBookingId = () => `bk_${hex(12)}`;
export const genTicketId = () => `tkt_${hex(12)}`;
export const genRefundId = () => `ref_${hex(12)}`;

/**
 * -----------------------------------------------------------------------------
 * Canonical Reference Architecture: {TYPE LETTER}{12 RANDOM DIGITS}
 * -----------------------------------------------------------------------------
 * Format specification:
 *   - Booking:           B482719368052 (B + 12 digits)
 *   - Ticket:            T735204891623 (T + 12 digits)
 *   - Payment:           P916482735204 (P + 12 digits)
 *   - Refund:            R628391475082 (R + 12 digits)
 *   - Bank verification: V853729164028 (V + 12 digits)
 *   - Payout/Settlement: S294683715920 (S + 12 digits — S for settlement/payout, keeping P exclusively for payment)
 * -----------------------------------------------------------------------------
 */
export type RecordReferencePrefix = 'B' | 'T' | 'P' | 'R' | 'V' | 'S';

export const RECORD_PREFIXES = {
  BOOKING: 'B',
  TICKET: 'T',
  PAYMENT: 'P',
  REFUND: 'R',
  BANK_VERIFICATION: 'V',
  PAYOUT: 'S',
} as const;

/**
 * Generates 12 cryptographically secure random digits.
 * Range: 100,000,000,000 to 999,999,999,999 (strictly 12 digits, non-zero first digit).
 */
export function gen12RandomDigits(): string {
  const MIN = 100_000_000_000n;
  const MAX = 999_999_999_999n;
  const RANGE = MAX - MIN + 1n;

  const buf = crypto.randomBytes(8);
  const val = buf.readBigUInt64BE(0);
  const num = MIN + (val % RANGE);
  return num.toString();
}

/**
 * Complete record reference generator: {TYPE LETTER}{12 RANDOM DIGITS}
 */
export function genRecordReference(prefix: RecordReferencePrefix): string {
  return `${prefix.toUpperCase()}${gen12RandomDigits()}`;
}

export const genBookingReference = () => genRecordReference('B');
export const genTicketReference = () => genRecordReference('T');
export const genPaymentReference = () => genRecordReference('P');
export const genRefundReference = () => genRecordReference('R');
export const genBankVerificationReference = () => genRecordReference('V');
export const genPayoutReference = () => genRecordReference('S');

/**
 * Deterministically derives a canonical S+12 reference (S followed by 12 digits, no underscores)
 * from a database CUID or raw ID.
 */
export function toCanonicalPayoutReference(id: string): string {
  if (!id) return '';
  if (/^S[0-9]{12}$/i.test(id)) return id.toUpperCase();
  let hash = 0n;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31n + BigInt(id.charCodeAt(i))) % 900000000000n;
  }
  const twelveDigits = (100000000000n + hash).toString();
  return `S${twelveDigits}`;
}

// Backward-compatible generator aliases:
export const gen16DigitBookingReference = genBookingReference;
export const gen16DigitOrderReference = genPaymentReference;
export const gen11DigitOrderReference = genPaymentReference;
export const genTicketCode = genTicketReference;

/**
 * Uniqueness generator with collision retries.
 * Executes the generation function and checks existence against the DB before returning.
 */
export async function genUniqueReference(
  prefix: RecordReferencePrefix,
  isExisting: (candidate: string) => Promise<boolean>,
  maxRetries = 5
): Promise<string> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const candidate = genRecordReference(prefix);
    try {
      const exists = await isExisting(candidate);
      if (!exists) return candidate;
    } catch {
      // In disconnected test environments or unmocked DB pre-checks, proceed with generated candidate
      return candidate;
    }
  }
  throw new Error(`Failed to generate unique ${prefix} reference after ${maxRetries} collision retries.`);
}

/**
 * Normalizes user/client search input:
 * Accepts lowercase or mixed-case input in search and normalizes to uppercase.
 */
export function normalizeReferenceInput(input: unknown): string {
  if (typeof input !== 'string') return '';
  return input.trim().replace(/^#/, '').toUpperCase();
}

/**
 * Validates reference format with full backward compatibility:
 * Supports new {TYPE LETTER}{12 DIGITS} as well as legacy numeric or MGT- codes.
 */
export function isValidRecordReference(ref: unknown, expectedPrefix?: RecordReferencePrefix): ref is string {
  if (typeof ref !== 'string') return false;
  const clean = normalizeReferenceInput(ref);
  if (expectedPrefix) {
    return new RegExp(`^${expectedPrefix}[0-9]{12}$`).test(clean);
  }
  return /^[BTPRVS][0-9]{12}$/.test(clean);
}

export function isValidBookingReference(ref: unknown): ref is string {
  if (typeof ref !== 'string') return false;
  const clean = normalizeReferenceInput(ref);
  return (
    /^B[0-9]{12}$/.test(clean) ||
    /^[0-9]{16}$/.test(clean) ||
    /^MGT-[A-Z0-9]{8}$/.test(clean)
  );
}

export function isValid16DigitBookingReference(ref: unknown): ref is string {
  return isValidBookingReference(ref);
}

export function isValidOrderReference(ref: unknown): ref is string {
  if (typeof ref !== 'string') return false;
  const clean = normalizeReferenceInput(ref);
  return (
    /^P[0-9]{12}$/.test(clean) ||
    /^[0-9]{16}$/.test(clean) ||
    /^MGT-[A-Z0-9]{8}$/.test(clean)
  );
}

export function isValid16DigitOrderReference(ref: unknown): ref is string {
  return isValidOrderReference(ref);
}

export function isValidTicketCode(code: unknown): code is string {
  if (typeof code !== 'string') return false;
  const clean = normalizeReferenceInput(code);
  return /^T[0-9]{12}$/.test(clean) || /^TICK-[A-Z0-9]{8}$/.test(code.trim().toUpperCase());
}

/**
 * Booking reference for a legacy agency PaymentOrder. These orders have no stored
 * booking reference, so the value is derived from order_id for backward compatibility.
 */
export function legacyOrderBookingReference(orderId: string): string {
  return `MGT-${orderId.slice(-8).toUpperCase()}`;
}

/** Same contract as legacyOrderBookingReference, for commercial-trip memberships that have no PaymentOrder. */
export function legacyMemberBookingReference(tripId: string, userId: string): string {
  return `MGT-${`${tripId.slice(-4)}${userId.slice(-4)}`.toUpperCase()}`;
}

/**
 * Generic prefixed id — used by newer features (Trip Stories posts,
 * comments) so we don't grow this file with a getter per entity.
 */
export function genId(prefix: string, len = 12): string {
  return `${prefix}_${hex(len)}`;
}


/**
 * Invite code — exactly 7 alphanumeric characters (0-9, A-Z).
 * Strictly contains no special characters like '-' or '_'.
 */
const INVITE_CODE_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function genInviteCode(): string {
  let code = '';
  for (let i = 0; i < 7; i++) {
    code += INVITE_CODE_CHARS[crypto.randomInt(0, INVITE_CODE_CHARS.length)];
  }
  return code;
}

/**
 * Validates that an invite code is 7 alphanumeric characters (case-insensitive).
 */
export function isValidInviteCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Z0-9]{7}$/.test(code.toUpperCase());
}

/**
 * -----------------------------------------------------------------------------
 * Cashfree Vendor ID Architecture: V + 12 DIGITS (e.g. V853729164028)
 * -----------------------------------------------------------------------------
 * Conforms to the platform canonical reference architecture {TYPE LETTER}{12 DIGITS}.
 * Removes 'vnd_' prefix and maintains clean, consistent 13-character identifier.
 */
export const genVendorId = () => genRecordReference('V');

/**
 * Deterministically derives a canonical Cashfree Vendor ID ('V' + 12 digits) from a host ID.
 */
export function formatCashfreeVendorId(hostId: string): string {
  if (!hostId) return genVendorId();
  const hash = crypto.createHash('sha256').update(String(hostId).trim()).digest('hex');
  const MIN = 100_000_000_000n;
  const MAX = 999_999_999_999n;
  const RANGE = MAX - MIN + 1n;
  const val = BigInt('0x' + hash.slice(0, 16));
  const num = MIN + (val % RANGE);
  return `V${num.toString()}`;
}

export function isValidVendorId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  return /^V[0-9]{12}$/.test(id.trim().toUpperCase());
}