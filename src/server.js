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

server.listen(env.port, () => {
  console.log(`Backend server listening on port ${env.port} (${env.nodeEnv})`);
});
