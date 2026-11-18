import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();

const prisma = new PrismaClient();

const EMAIL = 'mgtagency@mygrouptrip.in';
const RAW_PASSWORD = 'mgtagency1234';
const NAME = 'MGT Agency';
const PHONE = '+918328157703';

async function main() {
  console.log(`🔐 Creating login credentials for ${EMAIL}...`);

  const passwordHash = await bcrypt.hash(RAW_PASSWORD, 12);
  const normalizedEmail = EMAIL.toLowerCase().trim();

  // Check if user already exists
  const existingUser = await prisma.user.findFirst({
    where: {
      email: {
        equals: normalizedEmail,
        mode: 'insensitive',
      },
    },
  });

  let userId;
  if (existingUser) {
    userId = existingUser.user_id;
    console.log(`ℹ️ Existing user found (${userId}). Updating password and credentials...`);
    await prisma.user.update({
      where: { user_id: userId },
      data: {
        email: normalizedEmail,
        name: NAME,
        phone: PHONE,
        phone_verified_at: new Date(),
        password_hash: passwordHash,
        role: 'host',
        email_verified: true,
        account_status: 'ACTIVE',
      },
    });
  } else {
    userId = `user_${crypto.randomBytes(6).toString('hex')}`;
    console.log(`✨ Creating new user (${userId})...`);
    await prisma.user.create({
      data: {
        user_id: userId,
        email: normalizedEmail,
        name: NAME,
        phone: PHONE,
        phone_verified_at: new Date(),
        password_hash: passwordHash,
        role: 'host',
        auth_provider: 'phone',
        email_verified: true,
        account_status: 'ACTIVE',
      },
    });
  }

  // Ensure HOST and USER roles in user_roles table
  await prisma.userRole.upsert({
    where: { user_id_role: { user_id: userId, role: 'HOST' } },
    create: { user_id: userId, role: 'HOST' },
    update: {},
  });
  await prisma.userRole.upsert({
    where: { user_id_role: { user_id: userId, role: 'USER' } },
    create: { user_id: userId, role: 'USER' },
    update: {},
  });

  // Update HostProfile contact_phone if it exists
  await prisma.hostProfile.updateMany({
    where: { user_id: userId },
    data: { contact_phone: PHONE },
  });

  console.log('✅ Login details added successfully!');
  console.log('--------------------------------------------------');
  console.log(`Email:          ${normalizedEmail}`);
  console.log(`Phone:          ${PHONE} (verified: true)`);
  console.log(`Password:       ${RAW_PASSWORD}`);
  console.log(`PasswordHash:   ${passwordHash}`);
  console.log(`User ID:        ${userId}`);
  console.log(`Role:           host`);
  console.log('--------------------------------------------------');
}

main()
  .catch((e) => {
    console.error('❌ Error saving login details:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
