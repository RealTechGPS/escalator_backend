const prisma = require('../config/database');

const checkDatabaseConnection = async () => {
  await prisma.$queryRaw`SELECT 1`;
  return true;
};

module.exports = {
  checkDatabaseConnection,
};
