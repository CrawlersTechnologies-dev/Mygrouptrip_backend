import { describe, it, expect } from 'vitest';
import { haversineKm } from '../src/utils/geo.js';
import {
  genUserId,
  genTripId,
  isValidTripId,
  genMsgId,
  genInviteCode,
  isValidInviteCode,
  genGalleryImageId,
  genOrderId,
  genBookingId,
  genTicketId,
  genRefundId,
  genRecordReference,
  genBookingReference,
  genTicketReference,
  genPaymentReference,
  genRefundReference,
  genBankVerificationReference,
  genPayoutReference,
  isValidRecordReference,
  isValidBookingReference,
  isValidTicketCode,
  isValidOrderReference,
  normalizeReferenceInput,
} from '../src/utils/ids.js';
import { signAccessToken, verifyAccessToken } from '../src/utils/jwt.js';
import { hashPassword, verifyPassword } from '../src/utils/password.js';

describe('utils/geo', () => {
  it('haversine matches the Python implementation on a known trip', () => {
    // Delhi ↔ Mumbai ≈ 1150 km
    const d = haversineKm(28.6139, 77.209, 19.076, 72.8777);
    expect(d).toBeGreaterThan(1140);
    expect(d).toBeLessThan(1160);
  });

  it('returns 0 for the same point', () => {
    expect(haversineKm(12.34, 56.78, 12.34, 56.78)).toBeLessThan(1e-6);
  });
});

describe('utils/ids', () => {
  it('generates IDs with the correct prefixes and lengths', () => {
    expect(genUserId()).toMatch(/^user_[0-9a-f]{12}$/);
    expect(genTripId()).toMatch(/^trip_[0-9]{16}$/);
    expect(isValidTripId(genTripId())).toBe(true);
    expect(isValidTripId('trip_8f9a2b1c0d')).toBe(true); // backward compatibility
    expect(isValidTripId('trip_invalid')).toBe(false);
    expect(genMsgId()).toMatch(/^msg_[0-9a-f]{12}$/);
    expect(genGalleryImageId()).toMatch(/^[0-9a-f]{16}$/);
    const inviteCode = genInviteCode();
    expect(inviteCode).toMatch(/^[A-Z0-9]{7}$/);
    expect(inviteCode).not.toMatch(/[-_]/);
    expect(isValidInviteCode(inviteCode)).toBe(true);
    expect(genOrderId()).toMatch(/^ord_[0-9a-f]{12}$/);
    expect(genBookingId()).toMatch(/^bk_[0-9a-f]{12}$/);
    expect(genTicketId()).toMatch(/^tkt_[0-9a-f]{12}$/);
    expect(genRefundId()).toMatch(/^ref_[0-9a-f]{12}$/);
  });

  it('generates canonical {TYPE LETTER}{12 RANDOM DIGITS} record references', () => {
    // Booking: B + 12 digits
    const bookingRef = genBookingReference();
    expect(bookingRef).toMatch(/^B[0-9]{12}$/);
    expect(isValidBookingReference(bookingRef)).toBe(true);
    expect(isValidRecordReference(bookingRef, 'B')).toBe(true);

    // Ticket: T + 12 digits
    const ticketRef = genTicketReference();
    expect(ticketRef).toMatch(/^T[0-9]{12}$/);
    expect(isValidTicketCode(ticketRef)).toBe(true);
    expect(isValidRecordReference(ticketRef, 'T')).toBe(true);

    // Payment: P + 12 digits
    const paymentRef = genPaymentReference();
    expect(paymentRef).toMatch(/^P[0-9]{12}$/);
    expect(isValidOrderReference(paymentRef)).toBe(true);
    expect(isValidRecordReference(paymentRef, 'P')).toBe(true);

    // Refund: R + 12 digits
    const refundRef = genRefundReference();
    expect(refundRef).toMatch(/^R[0-9]{12}$/);
    expect(isValidRecordReference(refundRef, 'R')).toBe(true);

    // Bank verification: V + 12 digits
    const bankRef = genBankVerificationReference();
    expect(bankRef).toMatch(/^V[0-9]{12}$/);
    expect(isValidRecordReference(bankRef, 'V')).toBe(true);

    // Payout / Settlement: S + 12 digits (S reserved exclusively for settlements/payouts)
    const payoutRef = genPayoutReference();
    expect(payoutRef).toMatch(/^S[0-9]{12}$/);
    expect(isValidRecordReference(payoutRef, 'S')).toBe(true);
  });

  it('normalizes search input to uppercase and supports lowercase search matching', () => {
    expect(normalizeReferenceInput('b482719368052')).toBe('B482719368052');
    expect(normalizeReferenceInput('  #p916482735204  ')).toBe('P916482735204');
    expect(isValidBookingReference('b482719368052')).toBe(true);
    expect(isValidTicketCode('t735204891623')).toBe(true);
    expect(isValidOrderReference('p916482735204')).toBe(true);
  });

  it('preserves backwards compatibility for legacy references', () => {
    // Legacy 16-digit numeric references
    expect(isValidBookingReference('7194058263140572')).toBe(true);
    expect(isValidOrderReference('7194058263140572')).toBe(true);

    // Legacy MGT-XXXXXXXX format
    expect(isValidBookingReference('MGT-7K4P92XA')).toBe(true);
    expect(isValidOrderReference('MGT-7K4P92XA')).toBe(true);

    // Legacy TICK-XXXXXXXX format
    expect(isValidTicketCode('TICK-8F3KD921')).toBe(true);

    // Invalid format rejections
    expect(isValidBookingReference('bk_123456')).toBe(false);
    expect(isValidBookingReference('123')).toBe(false);
    expect(isValidTicketCode('tkt_123456')).toBe(false);
  });
});

describe('utils/jwt', () => {
  it('signs and verifies a token roundtrip', () => {
    process.env.JWT_SECRET = 'this-is-only-for-tests-please-change-me-32chars';
    const token = signAccessToken('user_abc', 'foo@bar.com');
    const payload = verifyAccessToken(token);
    expect(payload).not.toBeNull();
    expect(payload!.sub).toBe('user_abc');
    expect(payload!.email).toBe('foo@bar.com');
    expect(payload!.type).toBe('access');
  });

  it('rejects tampered tokens', () => {
    process.env.JWT_SECRET = 'this-is-only-for-tests-please-change-me-32chars';
    const token = signAccessToken('user_abc', 'foo@bar.com');
    const [h, p, s] = token.split('.');
    const tampered = `${h}.${p}.${s.slice(0, -3)}AAA`;
    expect(verifyAccessToken(tampered)).toBeNull();
  });
});

describe('utils/password', () => {
  it('hashes and verifies passwords', async () => {
    const hash = await hashPassword('hunter2');
    expect(hash).not.toBe('hunter2');
    expect(await verifyPassword('hunter2', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });
});

describe('shared/utils/crypto.util', () => {
  it('computes sha256 and hmacSha256 signatures deterministically', async () => {
    const { sha256, hmacSha256, generateQrHashPayload } = await import('../src/shared/utils/crypto.util.js');
    const hash = sha256('mgt-test-string');
    expect(hash).toHaveLength(64);
    expect(sha256('mgt-test-string')).toBe(hash);

    const hmac = hmacSha256('order_123|pay_456', 'secret_key_789');
    expect(hmac).toHaveLength(64);
    expect(hmacSha256('order_123|pay_456', 'secret_key_789')).toBe(hmac);

    const qrHash = generateQrHashPayload('bk_01', 'evt_01', 'usr_01');
    expect(qrHash).toMatch(/^MGT-TICKET-PASS:[A-F0-9]{24}$/);
  });
});

describe('shared/auth/rbac.service', () => {
  it('normalizes platform and trip roles correctly', async () => {
    const { normalizePlatformRole, normalizeTripRole, hasPlatformPermission, hasTripPermission } = await import('../src/shared/auth/rbac.service.js');

    // Platform roles
    expect(normalizePlatformRole('admin')).toBe('ADMIN');
    expect(normalizePlatformRole('ADMIN')).toBe('ADMIN');
    expect(normalizePlatformRole('user')).toBe('USER');
    expect(normalizePlatformRole(null)).toBe('USER');

    // Trip roles
    expect(normalizeTripRole('leader')).toBe('ORGANIZER');
    expect(normalizeTripRole('host')).toBe('ORGANIZER');
    expect(normalizeTripRole('co_leader')).toBe('CO_ORGANIZER');
    expect(normalizeTripRole('driver')).toBe('DRIVER');
    expect(normalizeTripRole('member')).toBe('MEMBER');
    expect(normalizeTripRole(null)).toBe('MEMBER');

    // Permissions
    const adminUser = { user_id: 'u1', role: 'admin', email: 'a@a.com', name: 'Admin' } as any;
    const regularUser = { user_id: 'u2', role: 'user', email: 'u@u.com', name: 'User' } as any;
    expect(hasPlatformPermission(adminUser, 'USER_MANAGE')).toBe(true);
    expect(hasPlatformPermission(regularUser, 'USER_MANAGE')).toBe(false);

    expect(hasTripPermission('ORGANIZER', 'TRIP_DELETE')).toBe(true);
    expect(hasTripPermission('MEMBER', 'TRIP_DELETE')).toBe(false);
  });
});

describe('utils/inviteCache', () => {
  it('manages in-memory invite cache lifecycle, gets, sets and deletes', async () => {
    const { getInviteCache } = await import('../src/utils/inviteCache.js');
    const cache = getInviteCache();
    await cache.set('INV12345', { trip_id: 'trp_01', role: 'member' });
    const fetched = await cache.get('INV12345');
    expect(fetched).toEqual({ trip_id: 'trp_01', role: 'member' });

    await cache.delete('INV12345');
    const deleted = await cache.get('INV12345');
    expect(deleted).toBeNull();
  });
});

describe('utils/httpError', () => {
  it('constructs HttpError with status code, message and properties', async () => {
    const { httpError } = await import('../src/utils/httpError.js');
    const err = httpError(404, 'Resource not found');
    expect(err.statusCode).toBe(404);
    expect(err.message).toBe('Resource not found');
  });
});

