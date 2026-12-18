import http from 'node:http';
import app from './app.js';
import { env } from './config/env.js';
import { prisma } from './config/prisma.js';

const server = http.createServer(app);

const shutdown = (signal) => {
  console.log(`${signal} received. Closing HTTP server...`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exitCode = 0;
  });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const checkDatabaseConnection = async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    console.log('Database: connected');
  } catch (err) {
    const reason = err?.code || err?.cause?.code || err?.message || 'Unknown error';
    console.error(`Database: not connected (${reason})`);
  }
};

server.listen(env.port, () => {
  console.log(`Backend server listening on port ${env.port} (${env.nodeEnv})`);
  void checkDatabaseConnection();
});
