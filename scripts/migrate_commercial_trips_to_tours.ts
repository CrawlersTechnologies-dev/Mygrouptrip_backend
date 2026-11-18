import { prisma } from '../src/shared/database/prisma.client.js';

/**
 * Migration Script: Migrate Commercial Trips to Tour + Departure Models
 * Non-destructive & Idempotent: Does NOT delete or modify original Trip rows.
 */
async function main() {
  console.log('🚀 Starting Commercial Trips to Tour & Departure Migration...');

  // 1. Query all commercial trips
  const commercialTrips = await prisma.trip.findMany({
    where: {
      OR: [
        { creator_type: 'PROFESSIONAL' },
        { is_commercial: true },
        { price_per_person: { gt: 0 } },
      ],
    },
    include: {
      leader: true,
    },
  });

  console.log(`Found ${commercialTrips.length} commercial trip(s) to process.`);

  let migratedCount = 0;
  let skippedCount = 0;

  for (const trip of commercialTrips) {
    try {
      // 2. Ensure leader has a HostProfile
      let hostProfile = await prisma.hostProfile.findUnique({
        where: { user_id: trip.leader_id },
      });

      if (!hostProfile) {
        hostProfile = await prisma.hostProfile.create({
          data: {
            user_id: trip.leader_id,
            display_name: trip.leader?.name || 'Tour Operator',
            professional_type: 'TOUR_OPERATOR',
            status: 'approved',
          },
        });
        console.log(`Created HostProfile (${hostProfile.host_id}) for leader ${trip.leader_id}`);
      }

      // Ensure BusinessMember OWNER record exists
      await prisma.businessMember.upsert({
        where: {
          host_id_user_id: {
            host_id: hostProfile.host_id,
            user_id: trip.leader_id,
          },
        },
        create: {
          host_id: hostProfile.host_id,
          user_id: trip.leader_id,
          role: 'OWNER',
          status: 'ACTIVE',
        },
        update: {
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      // 3. Check for existing Tour by deterministic slug
      const deterministicSlug = `tour-${trip.trip_id.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      let tour = await prisma.tour.findUnique({
        where: { slug: deterministicSlug },
      });

      if (!tour) {
        const startCity = (trip.start_location || 'Mumbai').split(',')[0].trim();
        const destCity = (trip.destination || 'Goa').split(',')[0].trim();
        const durationDays = (trip as any).duration_days || 3;

        tour = await prisma.tour.create({
          data: {
            host_id: hostProfile.host_id,
            title: trip.name,
            slug: deterministicSlug,
            summary: trip.description ? trip.description.slice(0, 150) : `${trip.name} commercial group tour`,
            description: trip.description || `${trip.name} organized by ${trip.leader?.name}`,
            duration_days: durationDays,
            duration_nights: Math.max(0, durationDays - 1),
            start_city: startCity,
            destination_city: destCity,
            cover_image_url: trip.cover_url || '',
            gallery_images: [],
            itinerary: [],
            inclusions: ['Transport', 'Guided Tour', 'Accommodation'],
            exclusions: ['Personal expenses'],
            cancellation_policy: 'Full refund up to 48 hours before departure.',
            is_featured: Boolean((trip as any).is_featured),
            status: 'PUBLISHED',
          },
        });

        // 4. Create primary Departure
        let startDate: Date;
        try {
          startDate = trip.travel_date ? new Date(trip.travel_date) : new Date(Date.now() + 7 * 86400000);
          if (isNaN(startDate.getTime())) {
            startDate = new Date(Date.now() + 7 * 86400000);
          }
        } catch {
          startDate = new Date(Date.now() + 7 * 86400000);
        }

        const endDate = new Date(startDate.getTime() + durationDays * 86400000);
        const pricePerPerson = (trip as any).price_per_person || 4999;
        const pricePaise = BigInt(Math.round(pricePerPerson * 100));
        const maxCapacity = (trip as any).max_capacity || (trip as any).total_capacity || 20;

        await prisma.departure.create({
          data: {
            tour_id: tour.tour_id,
            start_date: startDate,
            end_date: endDate,
            price_paise: pricePaise,
            total_seats: maxCapacity,
            booked_seats: 0,
            status: 'OPEN',
          },
        });

        console.log(`✅ Migrated Trip "${trip.name}" (${trip.trip_id}) -> Tour "${tour.title}" (${tour.tour_id})`);
        migratedCount++;
      } else {
        console.log(`ℹ️ Tour already exists for Trip "${trip.name}" (${trip.trip_id}), skipping.`);
        skippedCount++;
      }
    } catch (err) {
      console.error(`❌ Error migrating Trip ${trip.trip_id}:`, err);
    }
  }

  console.log(`\n🎉 Commercial Trips Migration Complete!`);
  console.log(`   Migrated: ${migratedCount}`);
  console.log(`   Skipped:  ${skippedCount}`);
  console.log(`   Total:    ${commercialTrips.length}`);
}

main()
  .catch((e) => {
    console.error('Fatal error during migration:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
