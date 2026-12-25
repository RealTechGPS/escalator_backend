import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { env } from './env.js';

const globalForPrisma = globalThis;

const createPrismaClient = () => {
  const adapter = new PrismaPg({
    connectionString: env.databaseUrl,
    options: '-c timezone=UTC',
  });
  return new PrismaClient({
    adapter,
    log: env.isProduction ? ['error'] : ['warn', 'error'],
  });
};

export const prisma = globalForPrisma.__prismaClient || createPrismaClient();

if (!env.isProduction) {
  globalForPrisma.__prismaClient = prisma;
}
