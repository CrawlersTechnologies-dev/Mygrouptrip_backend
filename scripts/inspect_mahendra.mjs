import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
dotenv.config();

const prisma = new PrismaClient();

async function main() {
  const users = await prisma.user.findMany({
    where: {
      OR: [
        { email: { contains: 'mahendra', mode: 'insensitive' } },
        { name: { contains: 'mahendra', mode: 'insensitive' } }
      ]
    },
    select: {
      user_id: true,
      email: true,
      name: true,
      role: true,
      google_sub: true,
      auth_provider: true,
      phone: true,
      password_hash: true,
      created_at: true,
      account_status: true,
      picture: true,
    }
  });

  console.log('Found users:', JSON.stringify(users, null, 2));
}

main().catch(console.error).finally(() => prisma.$disconnect());
