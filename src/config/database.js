const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('@prisma/client');
const env = require('./env');

const globalForPrisma = globalThis;

const createPrismaClient = () => {
  if (!env.databaseUrl) {
    throw new Error('DATABASE_URL is not configured in environment variables.');
  }

  const adapter = new PrismaPg({ connectionString: env.databaseUrl });
  return new PrismaClient({
    adapter,
    log: env.isProduction ? ['error'] : ['warn', 'error'],
  });
};

const prisma = globalForPrisma.__prismaClient || createPrismaClient();

if (!env.isProduction) {
  globalForPrisma.__prismaClient = prisma;
}

module.exports = prisma;
