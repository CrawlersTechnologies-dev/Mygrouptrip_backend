import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();

const prisma = new PrismaClient();

const EMAIL = 'test.traveler@mygrouptrip.in';
const RAW_PASSWORD = 'Travel@123';
const NAME = 'Test Traveler';
const PHONE = '+919182885678';

async function main() {
  console.log(`🔐 Setting up unified testing account for ${EMAIL} / ${PHONE}...`);

  const passwordHash = await bcrypt.hash(RAW_PASSWORD, 12);
  const normalizedEmail = EMAIL.toLowerCase().trim();

  // Remove any conflicting old test phone if attached elsewhere
  await prisma.user.updateMany({
    where: { phone: '+919876543210' },
    data: { phone: null, phone_verified_at: null },
  });

  // Check if user already exists by email or phone
  const existingUser = await prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: normalizedEmail, mode: 'insensitive' } },
        { phone: PHONE },
      ],
    },
  });

  let userId;
  if (existingUser) {
    userId = existingUser.user_id;
    console.log(`ℹ️ Existing user found (${userId}). Updating credentials...`);
    await prisma.user.update({
      where: { user_id: userId },
      data: {
        email: normalizedEmail,
        name: NAME,
        phone: PHONE,
        phone_verified_at: new Date(),
        password_hash: passwordHash,
        role: 'user',
        auth_provider: 'email',
        email_verified: true,
        account_status: 'ACTIVE',
      },
    });
  } else {
    userId = `user_${crypto.randomBytes(6).toString('hex')}`;
    console.log(`✨ Creating new traveler user (${userId})...`);
    await prisma.user.create({
      data: {
        user_id: userId,
        email: normalizedEmail,
        name: NAME,
        phone: PHONE,
        phone_verified_at: new Date(),
        password_hash: passwordHash,
        role: 'user',
        auth_provider: 'email',
        email_verified: true,
        account_status: 'ACTIVE',
      },
    });
  }

  // Ensure USER role in user_roles table
  await prisma.userRole.upsert({
    where: { user_id_role: { user_id: userId, role: 'USER' } },
    create: { user_id: userId, role: 'USER' },
    update: {},
  });

  console.log('✅ Testing traveler account ready!');
  console.log('==================================================');
  console.log(`Name:           ${NAME}`);
  console.log(`Email:          ${normalizedEmail}`);
  console.log(`Phone:          ${PHONE} (10-digit: 9182885678)`);
  console.log(`Password:       ${RAW_PASSWORD}`);
  console.log(`Role:           user`);
  console.log(`User ID:        ${userId}`);
  console.log('==================================================');
}

main()
  .catch((e) => {
    console.error('❌ Error creating testing account:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
