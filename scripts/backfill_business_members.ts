/**
 * MyGroupTrip v1.0-CANONICAL: BusinessMember Backfill Script
 * 
 * Ensures every existing HostProfile has a corresponding BusinessMember record
 * with role: 'OWNER' and status: 'ACTIVE'.
 */

import { prisma } from '../src/shared/database/prisma.client.js';

async function main() {
  console.log('🔄 Starting BusinessMember backfill for all HostProfiles...');

  const hostProfiles = await prisma.hostProfile.findMany({
    select: {
      host_id: true,
      user_id: true,
      display_name: true,
    },
  });

  console.log(`Found ${hostProfiles.length} HostProfiles to process.`);

  let createdCount = 0;
  let existingCount = 0;

  for (const hp of hostProfiles) {
    if (!hp.user_id) continue;

    const existing = await prisma.businessMember.findUnique({
      where: {
        host_id_user_id: {
          host_id: hp.host_id,
          user_id: hp.user_id,
        },
      },
    });

    if (existing) {
      existingCount++;
    } else {
      await prisma.businessMember.create({
        data: {
          host_id: hp.host_id,
          user_id: hp.user_id,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });
      createdCount++;
    }
  }

  console.log(`✅ Backfill complete!`);
  console.log(`   - Existing OWNER memberships: ${existingCount}`);
  console.log(`   - Newly created OWNER memberships: ${createdCount}`);
}

main()
  .catch((err) => {
    console.error('❌ Error executing BusinessMember backfill:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
