import { prisma } from '../src/shared/database/prisma.client.js';
import { hashPassword } from '../src/utils/password.js';
import { randomUUID } from 'crypto';

async function main() {
  const email = 'host@mygrouptrip.in';
  const password = 'Host@123456';
  const name = 'Verified Event Host';

  console.log('🧹 Cleaning up old host profiles and test host data...');

  // Find host profiles to clean
  const hostProfiles = await prisma.hostProfile.findMany({});
  for (const hp of hostProfiles) {
    await prisma.hostDocument.deleteMany({ where: { host_id: hp.host_id } });
    await prisma.hostBankAccount.deleteMany({ where: { host_id: hp.host_id } });
    await prisma.hostKyc.deleteMany({ where: { host_id: hp.host_id } });
    await prisma.hostProfile.delete({ where: { host_id: hp.host_id } });
  }

  // Remove old business memberships and legacy host roles
  await prisma.businessMember.deleteMany({});
  await prisma.userRole.deleteMany({ where: { role: 'HOST' } });

  console.log(`✨ Creating fresh approved Host account: ${email}...`);
  const passwordHash = await hashPassword(password);

  const existingUser = await prisma.user.findUnique({ where: { email } });
  const userId = existingUser?.user_id || randomUUID();

  if (existingUser) {
    await prisma.user.update({
      where: { email },
      data: {
        name,
        role: 'user',
        password_hash: passwordHash,
        email_verified: true,
      },
    });
  } else {
    await prisma.user.create({
      data: {
        user_id: userId,
        email,
        name,
        password_hash: passwordHash,
        role: 'user',
        email_verified: true,
      },
    });
  }

  // Create approved HostProfile
  const hostProfile = await prisma.hostProfile.create({
    data: {
      user_id: userId,
      status: 'approved',
      host_type: 'individual',
      professional_type: 'TOUR_OPERATOR',
      display_name: 'Himalayan Expeditions & Adventure Club',
      bio: 'Certified wilderness guide and group trip leader specializing in mountain treks and adventure travel.',
      step_completed: 5,
      submitted_at: new Date(),
      approved_at: new Date(),
    },
  });

  // Grant OWNER role in business_members table
  await prisma.businessMember.upsert({
    where: { host_id_user_id: { host_id: hostProfile.host_id, user_id: userId } },
    create: { host_id: hostProfile.host_id, user_id: userId, role: 'OWNER', status: 'ACTIVE' },
    update: { role: 'OWNER', status: 'ACTIVE' },
  });

  // Create verified HostKyc
  await prisma.hostKyc.create({
    data: {
      host_id: hostProfile.host_id,
      user_id: userId,
      doc_type: 'pan',
      pan_number: 'ABCDE1234F',
      pan_status: 'verified',
      verified_at: new Date(),
    },
  });

  // Create verified primary HostBankAccount
  await prisma.hostBankAccount.create({
    data: {
      host_id: hostProfile.host_id,
      user_id: userId,
      bank_name: 'HDFC Bank',
      bank_account_number: '50100234567890',
      ifsc_code: 'HDFC0001234',
      account_holder_name: 'Verified Event Host',
      upi_id: 'host@hdfcbank',
      is_primary: true,
      verification_status: 'verified',
      verified_at: new Date(),
    },
  });

  console.log('✅ Fresh approved Event Host account created successfully!');
  console.log(`Email: ${email}`);
  console.log(`Password: ${password}`);
  console.log(`Status: APPROVED (Ready to host events)`);
}

main()
  .catch((e) => {
    console.error('Error creating host user:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
