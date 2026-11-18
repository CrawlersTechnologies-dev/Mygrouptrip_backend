import { describe, it, expect } from 'vitest';
import {
  isPrivateKey,
  getPublicUrl,
  extractR2Key,
  generateShortId,
  generateStorageKey,
  generateKycStorageKey,
  getBucketForKey,
  isPrivateConfigured,
  uploadPrivateBytes,
  verifyKeyOwnership,
  resolveSecureUrl,
} from '../src/utils/storage.js';
import { env } from '../src/config/env.js';

describe('Cloudflare R2 Storage Security & Key Extraction', () => {
  it('identifies private keys correctly', () => {
    expect(isPrivateKey('kyc/host-123.jpg')).toBe(true);
    expect(isPrivateKey('kyc/user123/k8F2xQ91.jpg')).toBe(true);
    expect(isPrivateKey('agency/pancard/pan-123.jpg')).toBe(true);
    expect(isPrivateKey('agency/gstdoc/gst-123.pdf')).toBe(true);
    expect(isPrivateKey('agency/businessdoc/cert-123.pdf')).toBe(true);
    expect(isPrivateKey('chat/trips/trip-1/msg-1.webp')).toBe(true);
    expect(isPrivateKey('chat/trip123/R8k2P91x.webp')).toBe(true);
    expect(isPrivateKey('voice/trips/trip-1/v-1.webm')).toBe(true);
    expect(isPrivateKey('voice/trip123/A7m2Kp91.webm')).toBe(true);

    expect(isPrivateKey('avatars/avatar-1.jpg')).toBe(false);
    expect(isPrivateKey('avatars/user123/X8k29QaP.webp')).toBe(false);
    expect(isPrivateKey('trip-covers/trip-1/cover.jpg')).toBe(false);
    expect(isPrivateKey('trip-covers/trip123/P7x92LmQ.webp')).toBe(false);
    expect(isPrivateKey('gallery/trip123/M2p8Kx91.webp')).toBe(false);
    expect(isPrivateKey('stories/trip123/Q7a91Lm2.webp')).toBe(false);
    expect(isPrivateKey('agency-media/host123/k8F2xQ91.webp')).toBe(false);
    expect(isPrivateKey('agency/logo/logo-1.jpg')).toBe(false);
    expect(isPrivateKey('agency/user123/k8F2xQ91.jpg')).toBe(false);
  });

  it('getPublicUrl blocks private keys from being exposed', () => {
    expect(() => getPublicUrl('kyc/user123/doc123.pdf')).toThrow(/Cannot generate public CDN URL for private object/);
    expect(() => getPublicUrl('agency/pancard/pan.jpg')).toThrow(/Cannot generate public CDN URL for private object/);
    expect(() => getPublicUrl('chat/trip123/note.webp')).toThrow(/Cannot generate public CDN URL for private object/);
  });

  it('getBucketForKey routes private keys to the dedicated private bucket', () => {
    const publicBucket = env.R2_BUCKET_NAME!;

    if (isPrivateConfigured()) {
      const privateBucket = env.R2_PRIVATE_BUCKET_NAME!;
      // Private prefixes must resolve to the private bucket, never media
      expect(getBucketForKey('kyc/host-123/pan.webp')).toBe(privateBucket);
      expect(getBucketForKey('kyc/tour_operators/op_123/pan/x.pdf')).toBe(privateBucket);
      expect(getBucketForKey('kyc/agencies/ag_123/pan/x.pdf')).toBe(privateBucket);
      expect(getBucketForKey('agency/pancard/pan-123.jpg')).toBe(privateBucket);
      expect(getBucketForKey('agency/gstdoc/gst-123.pdf')).toBe(privateBucket);
      expect(getBucketForKey('agency/businessdoc/cert-123.pdf')).toBe(privateBucket);
      expect(getBucketForKey('chat/trip123/R8k2P91x.webp')).toBe(privateBucket);
      expect(getBucketForKey('voice/trip123/A7m2Kp91.webm')).toBe(privateBucket);
    } else {
      // FAIL CLOSED: without a private bucket, private keys must throw instead
      // of silently falling back to the public media bucket.
      expect(() => getBucketForKey('kyc/host-123/pan.webp')).toThrow(/R2_PRIVATE_BUCKET_NAME|private/);
      expect(() => getBucketForKey('chat/trip123/R8k2P91x.webp')).toThrow(/R2_PRIVATE_BUCKET_NAME|private/);
    }

    // Public prefixes resolve to the public media bucket
    expect(getBucketForKey('avatars/user123/X8k29QaP.webp')).toBe(publicBucket);
    expect(getBucketForKey('trip-covers/trip123/P7x92LmQ.webp')).toBe(publicBucket);
    expect(getBucketForKey('gallery/trip123/M2p8Kx91.webp')).toBe(publicBucket);
    expect(getBucketForKey('stories/trip123/Q7a91Lm2.webp')).toBe(publicBucket);
    expect(getBucketForKey('agency-media/host123/k8F2xQ91.webp')).toBe(publicBucket);
    expect(getBucketForKey('agency/user123/k8F2xQ91.jpg')).toBe(publicBucket);
  });

  it('uploadPrivateBytes fails closed for non-private keys', async () => {
    await expect(
      uploadPrivateBytes('gallery/trip123/cover.webp', Buffer.from('x'), 'image/webp'),
    ).rejects.toThrow(/private/i);
  });

  it('verifyKeyOwnership supports nested kyc/{typeFolder}/{ownerId} keys', () => {
    expect(verifyKeyOwnership('kyc/tour_operators/op_123/pan/abc12345.pdf', ['op_123'])).toBe(true);
    expect(verifyKeyOwnership('kyc/tour_operators/op_123/pan/abc12345.pdf', ['other'])).toBe(false);
    expect(verifyKeyOwnership('kyc/tour_operators/op_123/gst/abc12345.pdf', ['op_123'])).toBe(true);
    // Legacy layout (pre-layout-change objects) must still resolve for their owner
    expect(verifyKeyOwnership('kyc/agencies/ag_123/pan/abc12345.pdf', ['ag_123'])).toBe(true);
    expect(verifyKeyOwnership('kyc/agencies/ag_123/pan/abc12345.pdf', ['other'])).toBe(false);
  });

  it('generateKycStorageKey produces tenant-scoped private keys without PII', () => {
    const pan = 'ABCDE1234F';
    const key = generateKycStorageKey('ag_123', 'pan', 'pdf');
    expect(key).toBe('kyc/tour_operators/ag_123/pan/' + key.split('/').pop());
    expect(key).toMatch(/^kyc\/tour_operators\/ag_123\/pan\/[a-zA-Z0-9_-]{8}\.pdf$/);
    expect(key).not.toContain(pan);
    expect(key).not.toContain('John');
    expect(['pan', 'gst', 'business-registration', 'verification']).toContain(key.split('/')[3]);
  });

  it('resolveSecureUrl authorizes before signing and never returns raw private keys', async () => {
    const key = 'kyc/tour_operators/op_123/pan/abc12345.pdf';
    // Unauthorized tenant => '' (no URL, no key leaked)
    expect(await resolveSecureUrl(key, ['other'])).toBe('');
    // Authorized tenant => a usable URL, never the raw private key
    const resolved = await resolveSecureUrl(key, ['op_123']);
    expect(resolved).not.toBe('');
    expect(resolved.startsWith('kyc/')).toBe(false);
  });

  it('extractR2Key extracts keys across both old long formats and new short formats', () => {
    // Old formats with timestamps and descriptive prefixes
    expect(extractR2Key('https://cdn.mygrouptrip.in/avatars/avatar-usr123-1725345678.jpg')).toBe('avatars/avatar-usr123-1725345678.jpg');
    expect(extractR2Key('https://cdn.mygrouptrip.in/trip-covers/trip-1/img_1725345678_0.jpg')).toBe('trip-covers/trip-1/img_1725345678_0.jpg');
    expect(extractR2Key('https://cdn.mygrouptrip.in/gallery/trips/trip-1/original/img_123.webp')).toBe('gallery/trips/trip-1/original/img_123.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/agency-media/host-1/1725345678-abc-office.jpg')).toBe('agency-media/host-1/1725345678-abc-office.jpg');
    expect(extractR2Key('https://cdn.mygrouptrip.in/agency/pancard/pancard-usr123-1725345678-abc.jpg?token=xyz')).toBe('agency/pancard/pancard-usr123-1725345678-abc.jpg');
    expect(extractR2Key('https://cdn.mygrouptrip.in/chat/trips/trip-1/msg-1.webp#hash')).toBe('chat/trips/trip-1/msg-1.webp');

    // New standardized short formats
    expect(extractR2Key('https://cdn.mygrouptrip.in/agency-media/host123/k8F2xQ91.webp')).toBe('agency-media/host123/k8F2xQ91.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/trip-covers/trip123/P7x92LmQ.webp')).toBe('trip-covers/trip123/P7x92LmQ.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/gallery/trip123/M2p8Kx91.webp')).toBe('gallery/trip123/M2p8Kx91.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/stories/trip123/Q7a91Lm2.webp')).toBe('stories/trip123/Q7a91Lm2.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/chat/trip123/R8k2P91x.webp')).toBe('chat/trip123/R8k2P91x.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/voice/trip123/A7m2Kp91.webm')).toBe('voice/trip123/A7m2Kp91.webm');
    expect(extractR2Key('https://cdn.mygrouptrip.in/avatars/user123/X8k29QaP.webp')).toBe('avatars/user123/X8k29QaP.webp');
    expect(extractR2Key('https://cdn.mygrouptrip.in/kyc/user123/k8F2xQ91.jpg?token=abc')).toBe('kyc/user123/k8F2xQ91.jpg');
  });
});

describe('R2 Standardized Short Storage Key Generation', () => {
  it('generates an 8-character URL-safe random ID', () => {
    const id = generateShortId();
    expect(id).toHaveLength(8);
    expect(id).toMatch(/^[a-zA-Z0-9_-]{8}$/);
  });

  it('generates keys matching {folder}/{ownerId}/{shortRandomId}.{extension}', () => {
    const key = generateStorageKey('agency-media', 'host123', 'webp');
    const parts = key.split('/');

    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe('agency-media');
    expect(parts[1]).toBe('host123');

    const filePart = parts[2];
    const [randId, ext] = filePart.split('.');
    expect(randId).toHaveLength(8);
    expect(ext).toBe('webp');
  });

  it('contains no timestamps or original filenames', () => {
    const key = generateStorageKey('trip-covers', 'trip456', 'My Family Vacation Photo (2024).jpeg');
    // The random suffix may legitimately contain short words such as 'My'.
    expect(key).not.toContain('My Family Vacation Photo (2024)');
    expect(key).not.toMatch(/\d{10,13}/); // No unix epoch timestamps
    expect(key).toMatch(/^trip-covers\/trip456\/[a-zA-Z0-9_-]{8}\.jpeg$/);
  });

  it('preserves target extension without leading dots', () => {
    expect(generateStorageKey('avatars', 'u1', '.png')).toMatch(/^avatars\/u1\/[a-zA-Z0-9_-]{8}\.png$/);
    expect(generateStorageKey('voice', 't1', 'audio/webm')).toMatch(/^voice\/t1\/[a-zA-Z0-9_-]{8}\.webm$/);
  });

  it('produces unique keys across 1,000 generations without collisions', () => {
    const set = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const key = generateStorageKey('gallery', 'trip123', 'webp');
      set.add(key);
    }
    expect(set.size).toBe(1000);
  });

  it('KYC keys do not expose names, document numbers, or PII', () => {
    const panNumber = 'ABCDE1234F';
    const applicantName = 'Johnathan Doe';
    const key = generateStorageKey('kyc', 'user_abc987', 'jpg');

    expect(key).not.toContain(panNumber);
    expect(key).not.toContain('Johnathan');
    expect(key).not.toContain('Doe');
    expect(key).toMatch(/^kyc\/user_abc987\/[a-zA-Z0-9_-]{8}\.jpg$/);
  });
});
