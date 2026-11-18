import { prisma } from '../src/shared/database/prisma.client.js';
import { hashPassword } from '../src/utils/password.js';
import { randomUUID } from 'crypto';

async function main() {
  const email = 'admin@mygrouptrip.in';
  const password = 'Admin@123456';
  const name = 'System Administrator';

  const existing = await prisma.user.findUnique({ where: { email } });
  const passwordHash = await hashPassword(password);

  let userId = existing?.user_id;

  if (existing) {
    console.log(`Updating existing user ${email} to admin role...`);
    await prisma.user.update({
      where: { email },
      data: {
        role: 'admin',
        password_hash: passwordHash,
        email_verified: true,
      },
    });
  } else {
    console.log(`Creating new admin user ${email}...`);
    userId = randomUUID();
    await prisma.user.create({
      data: {
        user_id: userId,
        email,
        name,
        password_hash: passwordHash,
        role: 'admin',
        email_verified: true,
      },
    });
  }

  if (userId) {
    await prisma.userRole.upsert({
      where: { user_id_role: { user_id: userId, role: 'ADMIN' } },
      create: { user_id: userId, role: 'ADMIN' },
      update: {},
    });
  }

  console.log('✅ Admin user created/updated successfully!');
  console.log(`Email: ${email}`);
  console.log(`Password: ${password}`);
}

main()
  .catch((e) => {
    console.error('Error creating admin user:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
