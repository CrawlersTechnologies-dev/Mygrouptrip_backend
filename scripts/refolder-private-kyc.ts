/**
 * One-time refolder for the PRIVATE KYC layout change:
 *   kyc/agencies/{ownerId}/{docType}/{token}.{ext}  ->  kyc/tour_operators/{ownerId}/{docType}/{token}.{ext}
 *
 * New uploads already use the `kyc/tour_operators/...` layout (storage.ts
 * `generateKycStorageKey`). This moves objects written with the previous
 * `kyc/agencies/...` prefix so the private bucket keeps a single `kyc/` tree.
 * The ownerId segment is identical, so ownership checks remain valid.
 *
 * Process per object: CopyObject(private -> private, re-keyed) 
 * HeadObject(verify)  DeleteObject(old key). Idempotent; already-moved keys
 * are simply not listed. Both layouts are resolved by `verifyKeyOwnership`, so
 * even a partial run leaves documents accessible.
 *
 * Usage:
 *   npx tsx scripts/refolder-private-kyc.ts           # dry run (default)
 *   npx tsx scripts/refolder-private-kyc.ts --apply   # perform refolder
 *
 * Requires R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and
 * R2_PRIVATE_BUCKET_NAME in .env (loaded via src/config/env.ts).
 */
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { env } from '../src/config/env.js';
import { isPrivateConfigured } from '../src/utils/storage.js';

const LEGACY_KYC_PREFIX = 'kyc/agencies/';
const NEW_KYC_PREFIX = 'kyc/tour_operators/';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  if (!isConfiguredBucketSetup()) {
    console.error('❌ R2 storage is not fully configured. Check R2_ENDPOINT, access keys, R2_PRIVATE_BUCKET_NAME.');
    process.exit(1);
  }

  const privateBucket = env.R2_PRIVATE_BUCKET_NAME!.trim();

  const client = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT!,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    },
    forcePathStyle: true,
  });

  const pairs: Array<{ oldKey: string; newKey: string }> = [];
  {
    let token: string | undefined;
    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: privateBucket,
          Prefix: LEGACY_KYC_PREFIX,
          ...(token ? { ContinuationToken: token } : {}),
        })
      );
      for (const obj of res.Contents || []) {
        if (obj.Key && obj.Key.startsWith(LEGACY_KYC_PREFIX)) {
          const suffix = obj.Key.slice(LEGACY_KYC_PREFIX.length);
          pairs.push({ oldKey: obj.Key, newKey: `${NEW_KYC_PREFIX}${suffix}` });
        }
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  }

  console.log(
    `Found ${pairs.length} legacy kyc/agencies/... objects in private bucket '${privateBucket}'.`
  );
  for (const { oldKey, newKey } of pairs) {
    console.log(`  ${oldKey}  ->  ${newKey}`);
  }

  if (!apply) {
    console.log('\nDry run — no changes made. Pass --apply to copy to the new key and delete the old one.');
    return;
  }

  let copied = 0;
  let deleted = 0;
  let failed = 0;
  for (const { oldKey, newKey } of pairs) {
    if (oldKey === newKey) {
      console.log(`  = ${oldKey} (no-op)`);
      continue;
    }
    try {
      await client.send(
        new CopyObjectCommand({
          Bucket: privateBucket,
          Key: newKey,
          CopySource: `${privateBucket}/${encodeURIComponent(oldKey)}`,
        })
      );
      await client.send(new HeadObjectCommand({ Bucket: privateBucket, Key: newKey }));
      await client.send(new DeleteObjectCommand({ Bucket: privateBucket, Key: oldKey }));
      copied += 1;
      deleted += 1;
      console.log(`  ✔ ${oldKey} -> ${newKey}`);
    } catch (err) {
      failed += 1;
      console.error(`  ✖ ${oldKey}: ${(err as Error).message}`);
    }
  }

  console.log(`\nRefolder finished. copied=${copied} deleted=${deleted} failed=${failed}`);
  if (failed > 0) {
    console.error('Some objects failed. Re-run the script after resolving the errors.');
    process.exit(1);
  }
}

function isConfiguredBucketSetup(): boolean {
  return Boolean(
    env.R2_ENDPOINT &&
    env.R2_ACCESS_KEY_ID &&
    env.R2_SECRET_ACCESS_KEY &&
    isPrivateConfigured()
  );
}

main().catch((err) => {
  console.error('Refolder failed:', err);
  process.exit(1);
});