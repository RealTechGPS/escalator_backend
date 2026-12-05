import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('Missing DATABASE_URL in environment.');
}

const DEFAULT_ADMIN = {
  name: 'Super Admin',
  username: 'superadmin',
  password: 'superadmin',
};

const adapter = new PrismaPg({ connectionString: databaseUrl });
const prisma = new PrismaClient({ adapter });

try {
  const existing = await prisma.user.findUnique({
    where: { username: DEFAULT_ADMIN.username },
    select: { id: true, username: true },
  });

  if (existing) {
    console.log(`Seed skipped: SUPER_ADMIN "${existing.username}" already exists.`);
  } else {
    const created = await prisma.user.create({
      data: {
        name: DEFAULT_ADMIN.name,
        username: DEFAULT_ADMIN.username,
        password: DEFAULT_ADMIN.password,
        role: 'SUPER_ADMIN',
        orgId: null,
        isActive: true,
      },
      select: { id: true, name: true, username: true, role: true },
    });
    console.log(`Seed created SUPER_ADMIN "${created.username}" (${created.id}).`);
  }
} finally {
  await prisma.$disconnect();
}
