/**
 * Seed script — creates the admin user and (optionally) a handful of demo
 * rows so a fresh Supabase database has enough data to click around.
 *
 *   yarn seed
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';

const prisma = new PrismaClient();

function hex(n: number): string {
  return uuidv4().replace(/-/g, '').slice(0, n);
}

async function main(): Promise<void> {
  const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || '';
  if (!adminEmail || !adminPassword) {
    // eslint-disable-next-line no-console
    console.error('ADMIN_EMAIL and ADMIN_PASSWORD must be set to run the seed script (no defaults baked in).');
    process.exit(1);
  }

  const hash = await bcrypt.hash(adminPassword, 12);
  const existing = await prisma.user.findUnique({ where: { email: adminEmail } });
  if (existing === null) {
    await prisma.user.upsert({
      where: { email: adminEmail },
      update: {},
      create: {
        user_id: `user_${hex(12)}`,
        email: adminEmail,
        name: 'Admin',
        password_hash: hash,
        picture: '',
        role: 'admin',
        auth_provider: 'email',
      },
    });
    // eslint-disable-next-line no-console
    console.log(`Seeded admin user: ${adminEmail}`);
  } else {
    // Never reset an existing admin's password hash — preserve operator-set credentials.
    await prisma.user.update({
      where: { email: adminEmail },
      data: { role: 'admin' },
    });
    // eslint-disable-next-line no-console
    console.log(`Admin already exists, preserved password and synced role: ${adminEmail}`);
  }
}

main()
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
