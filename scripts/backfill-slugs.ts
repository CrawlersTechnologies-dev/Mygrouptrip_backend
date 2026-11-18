import { prisma } from '../src/shared/database/prisma.client.js';
import { generateUniqueOperatorSlug, generateUniqueTripSlug } from '../src/utils/slug.js';

export async function backfillSlugs() {
  console.log('Starting slug backfill...');

  // 1. Backfill HostProfiles
  const hosts = await prisma.hostProfile.findMany({
    where: {
      OR: [
        { slug: null },
        { slug: '' },
      ],
    },
    include: {
      user: {
        select: { name: true },
      },
    },
  });

  console.log(`Found ${hosts.length} host profiles needing slugs.`);

  for (const host of hosts) {
    const rawName = host.display_name || host.legal_business_name || host.user?.name || 'tour-operator';
    const slug = await generateUniqueOperatorSlug(rawName, host.host_id);
    await prisma.hostProfile.update({
      where: { host_id: host.host_id },
      data: { slug },
    });
    console.log(`Assigned slug "${slug}" to HostProfile ${host.host_id} (${rawName})`);
  }

  // 2. Backfill Trips
  const trips = await prisma.trip.findMany({
    where: {
      OR: [
        { slug: null },
        { slug: '' },
      ],
    },
  });

  console.log(`Found ${trips.length} trips needing slugs.`);

  for (const trip of trips) {
    const slug = await generateUniqueTripSlug(trip.name, trip.host_profile_id, trip.trip_id);
    await prisma.trip.update({
      where: { trip_id: trip.trip_id },
      data: { slug },
    });
    console.log(`Assigned slug "${slug}" to Trip ${trip.trip_id} (${trip.name})`);
  }

  console.log('Slug backfill completed successfully.');
}

if (process.argv[1]?.includes('backfill-slugs')) {
  backfillSlugs()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Backfill failed:', err);
      process.exit(1);
    });
}
