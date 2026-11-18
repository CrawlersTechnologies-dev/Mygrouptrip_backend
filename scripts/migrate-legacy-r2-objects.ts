/**
 * One-time migration: legacy KYC / chat / voice objects that live in the PUBLIC
 * media bucket (`mygrouptrip-media`) are moved to the PRIVATE bucket
 * (`mgt-private`), since public/private routing only applies to new uploads.
 *
 * Process per object: CopyObject(public -> private, same key) 
 * HeadObject(verify private)  DeleteObject(public). Safe to re-run (idempotent;
 * already-migrated keys simply won't be listed).
 *
 * Usage:
 *   npx tsx scripts/migrate-legacy-r2-objects.ts           # dry run (default)
 *   npx tsx scripts/migrate-legacy-r2-objects.ts --apply   # perform migration
 *
 * Requires R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
 * and R2_PRIVATE_BUCKET_NAME in .env (loaded via src/config/env.ts).
 */
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { env } from '../src/config/env.js';
import { isPrivateKey, isPrivateConfigured } from '../src/utils/storage.js';

const LEGACY_PRIVATE_PREFIXES = ['kyc/', 'chat/', 'voice/', 'agency/'];

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  if (!isConfiguredBucketSetup()) {
    console.error('❌ R2 storage is not fully configured. Check R2_ENDPOINT, access keys, R2_BUCKET_NAME, R2_PRIVATE_BUCKET_NAME.');
    process.exit(1);
  }

  const publicBucket = env.R2_BUCKET_NAME!.trim();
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

  const keys: string[] = [];
  for (const prefix of LEGACY_PRIVATE_PREFIXES) {
    let token: string | undefined;
    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: publicBucket,
          Prefix: prefix,
          ...(token ? { ContinuationToken: token } : {}),
        })
      );
      for (const obj of res.Contents || []) {
        if (obj.Key && isPrivateKey(obj.Key)) keys.push(obj.Key);
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  }

  const unique = [...new Set(keys)];
  console.log(
    `Found ${unique.length} legacy private objects in public bucket '${publicBucket}'.`
  );
  for (const key of unique) {
    console.log(`  ${key}`);
  }

  if (!apply) {
    console.log('\nDry run — no changes made. Pass --apply to copy to the private ');
    console.log(`bucket '${privateBucket}', verify, and delete from the public bucket.`);
    return;
  }

  let copied = 0;
  let deleted = 0;
  let failed = 0;
  for (const key of unique) {
    try {
      await client.send(
        new CopyObjectCommand({
          Bucket: privateBucket,
          Key: key,
          CopySource: `${publicBucket}/${encodeURIComponent(key)}`,
        })
      );
      await client.send(new HeadObjectCommand({ Bucket: privateBucket, Key: key }));
      await client.send(new DeleteObjectCommand({ Bucket: publicBucket, Key: key }));
      copied += 1;
      deleted += 1;
      console.log(`  ✔ ${key}`);
    } catch (err) {
      failed += 1;
      console.error(`  ✖ ${key}: ${(err as Error).message}`);
    }
  }

  console.log(`\nMigration finished. copied=${copied} deleted=${deleted} failed=${failed}`);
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
    env.R2_BUCKET_NAME &&
    isPrivateConfigured()
  );
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});