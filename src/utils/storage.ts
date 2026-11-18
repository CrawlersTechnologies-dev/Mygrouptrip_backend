import { randomBytes } from 'crypto';
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand, DeleteObjectsCommand, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Cloudflare R2 object storage service (S3-compatible via aws-sdk v3).
 *
 * R2 credentials never leave the backend — the frontend only ever sees the
 * URLs this service hands back. Falls back to a presigned GET URL when
 * R2_PUBLIC_URL is not configured.
 *
 * Two-bucket layout:
 *  - Public media bucket (R2_BUCKET_NAME, e.g. `mygrouptrip-media`) — photos,
 *    logos, gallery, trip covers, stories.
 *  - Dedicated private bucket (R2_PRIVATE_BUCKET_NAME, e.g. `mgt-private`) —
 *    sensitive personal data: KYC documents, verification photos, chat & voice
 *    payloads, agency business docs. Same R2 account credentials; keys are
 *    routed by the `isPrivateKey` prefixes. The private bucket is NOT created
 *    at runtime in production (verify-only, fail closed); dev/test may lazily
 *    create it.
 */

/**
 * Generates an 8-character cryptographically secure URL-safe random ID.
 * Entropy: 6 random bytes = 48 bits of entropy (2.81 × 10^14 combinations).
 */
export function generateShortId(): string {
  return randomBytes(6).toString('base64url').slice(0, 8);
}

/**
 * Generates a clean, standardized, short R2 object key:
 * Format: {folder}/{ownerId}/{shortRandomId}.{extension}
 *
 * Example:
 * generateStorageKey("agency-media", "host123", "webp")
 *   -> "agency-media/host123/k8F2xQ91.webp"
 */
export function generateStorageKey(folder: string, ownerId: string, extension: string): string {
  const cleanFolder = folder.replace(/^\/+|\/+$/g, '');
  const cleanOwnerId = (ownerId || 'general').replace(/^\/+|\/+$/g, '');
  const extPart = extension.includes('/') ? extension.split('/').pop()! : extension;
  const cleanExt = (extPart.includes('.') ? extPart.split('.').pop()! : extPart).replace(/^\.+/, '').toLowerCase() || 'jpg';
  const shortId = generateShortId();
  return `${cleanFolder}/${cleanOwnerId}/${shortId}.${cleanExt}`;
}

/**
 * Entity-type folder used under kyc/. All agencies on this platform register as
 * TOUR_OPERATOR (see saveAgencyDraft — professional_type is hardcoded there), so
 * the private KYC tree follows: kyc/tour_operators/{operatorId}/...
 */
const KYC_TYPE_FOLDER = 'tour_operators';

/**
 * Standardized private KYC / personal-data object key:
 *   kyc/tour_operators/{operatorId}/{docType}/{shortRandomId}.{extension}
 *
 * docType is one of: pan | gst | business-registration | verification.
 * No PII (name, PAN/GST number, email, phone) ever appears in the key.
 */
export function generateKycStorageKey(ownerId: string, docType: string, extension: string): string {
  const cleanOwnerId = (ownerId || 'general').replace(/^\/+|\/+$/g, '');
  const cleanDocType = (docType || 'document').replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'document';
  const extPart = extension.includes('/') ? extension.split('/').pop()! : extension;
  const cleanExt = (extPart.includes('.') ? extPart.split('.').pop()! : extPart).replace(/^\.+/, '').toLowerCase() || 'jpg';
  const shortId = generateShortId();
  return `kyc/${KYC_TYPE_FOLDER}/${cleanOwnerId}/${cleanDocType}/${shortId}.${cleanExt}`;
}

let _client: S3Client | null = null;

export function isConfigured(): boolean {
  return Boolean(
    env.R2_ENDPOINT && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_NAME,
  );
}

export function missingConfigMessage(): string {
  const missing: string[] = [];
  if (!env.R2_ENDPOINT) missing.push('R2_ENDPOINT');
  if (!env.R2_ACCESS_KEY_ID) missing.push('R2_ACCESS_KEY_ID');
  if (!env.R2_SECRET_ACCESS_KEY) missing.push('R2_SECRET_ACCESS_KEY');
  if (!env.R2_BUCKET_NAME) missing.push('R2_BUCKET_NAME');
  return `Gallery storage is not configured. Missing: ${missing.join(', ')}.`;
}

function getClient(): S3Client {
  if (_client) return _client;
  if (!isConfigured()) throw new Error(missingConfigMessage());
  _client = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT!,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    },
    forcePathStyle: true,
  });
  return _client;
}

const PRIVATE_PREFIXES = ['kyc/', 'agency/pancard', 'agency/gstdoc', 'agency/businessdoc', 'chat/', 'voice/', 'departure-evidence/'];

export function isPrivateKey(key: string): boolean {
  return PRIVATE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function isPrivateConfigured(): boolean {
  return Boolean(env.R2_PRIVATE_BUCKET_NAME && env.R2_PRIVATE_BUCKET_NAME.trim() && isConfigured());
}

/**
 * Resolves which bucket an object key belongs to. FAILS CLOSED for private keys:
 * a missing private bucket must never route KYC / personal data into the public
 * media bucket.
 */
export function getBucketForKey(key: string | null | undefined): string {
  const isPrivate = isPrivateKey(key || '');
  if (isPrivate && isPrivateConfigured()) {
    return env.R2_PRIVATE_BUCKET_NAME!.trim();
  }
  if (isPrivate) {
    throw new Error('R2_PRIVATE_BUCKET_NAME is not configured. Private object storage is unavailable and cannot fall back to the public bucket.');
  }
  return env.R2_BUCKET_NAME!;
}

let _privateBucketEnsured: Promise<void> | null = null;

/**
 * Ensures the dedicated private bucket is usable.
 *  - Non-production: may lazily create the bucket (dev/test convenience).
 *  - Production: NEVER creates buckets — runtime credentials must not be able
 *    to. Verifies the bucket exists and is accessible, failing closed.
 */
async function ensurePrivateBucket(client: S3Client): Promise<void> {
  if (!isPrivateConfigured()) return;
  if (_privateBucketEnsured) return _privateBucketEnsured;
  const bucket = env.R2_PRIVATE_BUCKET_NAME!.trim();
  const isProd = env.NODE_ENV === 'production';
  _privateBucketEnsured = (async () => {
    if (isProd) {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        logger.error({ err, bucket, status }, '[R2_STORAGE] Private bucket missing or inaccessible. Check mgt-private provisioned in R2.');
        _privateBucketEnsured = null;
        throw err;
      }
      return;
    }
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
      logger.info({ bucket }, '[R2_STORAGE] Private bucket ready (created for development)');
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (status === 409 || status === 200) return; // already owned by us
      logger.warn({ err, bucket }, '[R2_STORAGE] Failed to ensure private bucket');
    }
  })();
  return _privateBucketEnsured;
}

/**
 * Explicit private-object upload API for KYC / personal data.
 * Fails closed: refuses non-private keys and missing private-bucket config.
 */
export async function uploadPrivateBytes(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
  cacheControl?: string,
): Promise<void> {
  if (!isPrivateKey(key)) {
    throw new Error(`Refusing private upload for non-private key: ${key}`);
  }
  if (!isPrivateConfigured()) {
    throw new Error('R2_PRIVATE_BUCKET_NAME is not configured. Private object storage is unavailable.');
  }
  const client = getClient();
  await ensurePrivateBucket(client);
  const bucket = getBucketForKey(key);
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl || 'private, no-cache, no-store',
      }),
    );
  } catch (err) {
    logger.error({ err, key, bucket }, 'R2 private upload failed');
    throw err;
  }
}

export async function uploadBytes(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
  cacheControl?: string,
): Promise<void> {
  const client = getClient();
  const isPrivate = isPrivateKey(key);
  if (isPrivate) await ensurePrivateBucket(client);
  const bucket = getBucketForKey(key);
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl || (isPrivate ? 'private, no-cache, no-store' : 'public, max-age=31536000, immutable'),
      }),
    );
  } catch (err) {
    logger.error({ err, key, bucket }, 'R2 upload failed');
    throw err;
  }
}

export async function deleteObject(key: string | null | undefined): Promise<void> {
  if (!key) return;
  const client = getClient();
  const bucket = getBucketForKey(key);
  try {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    logger.warn({ err, key, bucket }, 'R2 delete failed');
  }
}

export async function deleteObjects(keys: Array<string | null | undefined>): Promise<void> {
  const valid = keys.filter((k): k is string => Boolean(k));
  if (valid.length === 0) return;
  const client = getClient();

  const byBucket = new Map<string, string[]>();
  for (const key of valid) {
    const bucket = getBucketForKey(key);
    const list = byBucket.get(bucket) || [];
    list.push(key);
    byBucket.set(bucket, list);
  }

  await Promise.all(
    [...byBucket.entries()].map(async ([bucket, bucketKeys]) => {
      try {
        await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: bucketKeys.map((Key) => ({ Key })) },
          }),
        );
      } catch (err) {
        logger.warn({ err, bucket, keys: bucketKeys }, 'R2 bulk delete failed');
      }
    }),
  );
}

export interface StoredObject {
  key: string;
  size: number;
  lastModified: Date | null;
}

/** Lists every object under a prefix (in its routed bucket), following continuation tokens. */
export async function listObjects(prefix: string, maxObjects = 10_000): Promise<StoredObject[]> {
  const client = getClient();
  const bucket = getBucketForKey(prefix);
  const objects: StoredObject[] = [];
  let token: string | undefined;
  do {
    const res = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const o of res.Contents || []) {
      if (o.Key) objects.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? null });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token && objects.length < maxObjects);
  return objects;
}

export async function deletePrefix(prefix: string): Promise<void> {
  if (!isConfigured() || !prefix) return;
  const client = getClient();
  const bucket = getBucketForKey(prefix);
  try {
    const listRes = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
      })
    );

    const keys = (listRes.Contents || []).map((o) => o.Key).filter((k): k is string => Boolean(k));
    if (keys.length > 0) {
      await deleteObjects(keys);
      logger.info({ prefix, bucket, count: keys.length }, '[R2_STORAGE] Deleted R2 objects by prefix');
    }
  } catch (err) {
    logger.warn({ err, prefix, bucket }, '[R2_STORAGE] Failed to delete R2 objects by prefix');
  }
}

/**
 * Extracts R2 object key from any public CDN URL, presigned URL, or relative path.
 * Supports all bucket folders: agency-media, agency, avatars, brand_logos, chat, gallery, kyc, stories, trip-covers, voice.
 */
export function extractR2Key(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;

  // 1. Strip configured public CDN domain
  if (env.R2_PUBLIC_URL && url.startsWith(env.R2_PUBLIC_URL)) {
    const stripped = url.replace(`${env.R2_PUBLIC_URL.replace(/\/$/, '')}/`, '').split(/[?#]/)[0];
    if (stripped) return stripped;
  }

  // 2. Match against all known folder prefixes
  const match = url.match(/(agency-media|agency|avatars|brand_logos|chat|gallery|kyc|stories|trip-covers|voice)\/[^?#]+/);
  return match ? match[0] : null;
}

/**
 * Short-lived signed URL for private objects (default 900s / 15 minutes).
 */
export async function getPrivateSignedUrl(key: string, expiresIn = 900): Promise<string> {
  const isProd = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';
  if (!isConfigured()) {
    if (isProd) {
      throw new Error(missingConfigMessage());
    }
    return `https://mock-storage.mygrouptrip.in/${key}?expires=${expiresIn}&mock=true`;
  }
  const client = getClient();
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: getBucketForKey(key), Key: key }),
    { expiresIn },
  );
}

/**
 * Public CDN URL for public media assets.
 * Rejects private keys to prevent accidental leaks.
 */
export function getPublicUrl(key: string): string {
  if (isPrivateKey(key)) {
    logger.warn({ key }, '[R2_STORAGE] Attempted to generate public URL for private key. Refusing.');
    throw new Error(`Cannot generate public CDN URL for private object: ${key}`);
  }
  if (!env.R2_PUBLIC_URL) {
    throw new Error('R2_PUBLIC_URL is not configured for public assets');
  }
  return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
}

/**
 * Standard getPresignedUrl with safe default 1-hour expiry.
 */
export async function getPresignedUrl(key: string, expiresIn = 3600): Promise<string> {
  const isProd = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';
  if (!isConfigured()) {
    if (isProd) {
      throw new Error(missingConfigMessage());
    }
    return `https://mock-storage.mygrouptrip.in/${key}?expires=${expiresIn}&mock=true`;
  }
  const client = getClient();
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: getBucketForKey(key), Key: key }),
    { expiresIn },
  );
}

/**
 * Universal safe URL resolver:
 * Routes private keys (kyc, chat, voice, pan/gst docs) to getPrivateSignedUrl.
 * Routes public keys to the public CDN domain.
 */
export async function getUrl(key: string, expiresIn = 900): Promise<string> {
  if (isPrivateKey(key)) {
    return getPrivateSignedUrl(key, expiresIn);
  }
  if (env.R2_PUBLIC_URL) {
    return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
  }
  return getPresignedUrl(key, expiresIn);
}

/**
 * Validates that an object key belongs to one of the authorized owner IDs (user_id or host_id).
 * Supports modern short keys ({folder}/{ownerId}/{shortId}.{ext}) and legacy keys.
 */
export function verifyKeyOwnership(
  key: string | null | undefined,
  allowedOwnerIds: Array<string | null | undefined>
): boolean {
  if (!key || typeof key !== 'string') return false;
  const validOwners = allowedOwnerIds.filter((id): id is string => Boolean(id && typeof id === 'string' && id.trim()));
  if (validOwners.length === 0) return false;

  const parts = key.split(/[/?#]/);
  // Modern key: "folder/ownerId/randId.ext"
  if (parts.length >= 2) {
    const keyOwner = parts[1];
    // Nested private KYC key: "kyc/{typeFolder}/{ownerId}/{docType}/{randId}.ext"
    // `agencies` is retained as a legacy type folder so objects written before
    // the layout change still resolve for their owner.
    const nestedOwner =
      parts[0] === 'kyc' && parts[1] && (parts[1] === 'tour_operators' || parts[1] === 'agencies')
        ? parts[2]
        : null;
    if (validOwners.includes(keyOwner) || (nestedOwner && validOwners.includes(nestedOwner))) {
      return true;
    }
  }

  // Legacy key format check: e.g. "agency/pancard/pancard-usr123-1725345678-abc.jpg"
  return validOwners.some((owner) => key.includes(owner));
}

/**
 * Collects unique R2 object keys from a list of stored media references
 * (plain keys, CDN URLs, or signed URLs). Used for cleanup on deletion so
 * private objects (KYC docs, chat/voice) are removed with their records.
 */
export function extractKeysFromValues(values: Array<string | null | undefined>): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || typeof value !== 'string') continue;
    const key = extractR2Key(value);
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/**
 * Resolves a stored media reference (object key or existing URL) to a
 * short-lived URL HANDLING AUTHORIZATION FIRST:
 *  1. If the key is private, ownership is verified BEFORE signing — an
 *     unauthorized/wrong-tenancy key returns '' (never a signed URL).
 *  2. Public keys resolve to the public CDN URL.
 */
export async function resolveSecureUrl(
  value: string | null | undefined,
  allowedOwnerIds: Array<string | null | undefined>,
  expiresIn = 900,
): Promise<string> {
  if (!value || typeof value !== 'string') return '';
  const key = extractR2Key(value);
  if (!key) return value; // data:/blob:/http URLs carry their own access, return unchanged

  if (isPrivateKey(key)) {
    if (!verifyKeyOwnership(key, allowedOwnerIds)) {
      logger.warn(
        { key },
        '[STORAGE_IDOR] Access denied in resolveSecureUrl: key does not belong to authorized tenant',
      );
      return '';
    }
    try {
      return await getPrivateSignedUrl(key, expiresIn);
    } catch (err) {
      logger.warn({ err, key }, '[R2_STORAGE] Failed to sign private URL in resolveSecureUrl');
      return '';
    }
  }

  if (env.R2_PUBLIC_URL) {
    return getPublicUrl(key);
  }
  return value;
}

/**
 * Resolves a private signed URL strictly after verifying tenant ownership.
 * Fails closed with an error if key ownership check fails.
 */
export async function getSecureDocumentUrl(
  key: string,
  allowedOwnerIds: Array<string | null | undefined>,
  expiresIn = 900
): Promise<string> {
  if (!verifyKeyOwnership(key, allowedOwnerIds)) {
    logger.warn(
      { key },
      '[STORAGE_IDOR] Access denied: Key does not belong to authorized tenant'
    );
    throw new Error('Unauthorized: You do not have permission to access this document.');
  }
  return getPrivateSignedUrl(key, expiresIn);
}
