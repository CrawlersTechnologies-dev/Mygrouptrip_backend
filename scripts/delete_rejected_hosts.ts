import { prisma } from '../src/shared/database/prisma.client.js';

async function main() {
  console.log('🧹 Purging rejected host profiles...');
  const rejectedProfiles = await prisma.hostProfile.findMany({
    where: { status: 'rejected' },
  });

  for (const hp of rejectedProfiles) {
    console.log(`Deleting rejected host profile: ${hp.host_id} (User: ${hp.user_id})`);
    await prisma.hostDocument.deleteMany({ where: { host_id: hp.host_id } });
    await prisma.hostBankAccount.deleteMany({ where: { host_id: hp.host_id } });
    await prisma.hostKyc.deleteMany({ where: { host_id: hp.host_id } });
    await prisma.hostProfile.delete({ where: { host_id: hp.host_id } });
    
    await prisma.businessMember.deleteMany({
      where: { host_id: hp.host_id },
    }).catch(() => { });
    await prisma.userRole.deleteMany({
      where: { user_id: hp.user_id, role: 'HOST' },
    }).catch(() => { });
  }

  console.log(`✅ Deleted ${rejectedProfiles.length} rejected host profile(s).`);
}

main()
  .catch((e) => {
    console.error('Error purging rejected host profiles:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
