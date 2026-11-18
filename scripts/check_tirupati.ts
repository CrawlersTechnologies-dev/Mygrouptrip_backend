import { prisma } from '../src/shared/database/prisma.client.js';

async function main() {
  const tours = await prisma.tour.findMany({
    take: 5,
    include: {
      departures: true,
      host: true
    }
  });
  console.log('Tours:', JSON.stringify(tours.map(t => ({
    id: t.tour_id,
    title: t.title,
    slug: t.slug,
    operator: t.host?.display_name || t.host?.legal_business_name,
    departures: t.departures.map(d => ({
      id: d.departure_id,
      tour_id: d.tour_id,
      start_date: d.start_date,
      status: d.status
    }))
  })), null, 2));

  const commercialTrips = await prisma.trip.findMany({
    where: {
      creator_type: 'PROFESSIONAL'
    },
    take: 5,
    include: {
      members: true,
      host_profile: true
    }
  });
  console.log('Commercial trips:', JSON.stringify(commercialTrips.map(t => ({
    trip_id: t.trip_id,
    name: t.name,
    slug: t.slug,
    creator_type: t.creator_type,
    members: t.members.length,
    disabled_features: t.disabled_features
  })), null, 2));
}

main().catch(console.error).finally(() => process.exit(0));
