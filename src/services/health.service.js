const healthRepository = require('../repositories/health.repository');

const getHealthStatus = async () => {
  let databaseStatus = 'up';

  try {
    await healthRepository.checkDatabaseConnection();
  } catch {
    databaseStatus = 'down';
  }

  return {
    status: databaseStatus === 'up' ? 'ok' : 'degraded',
    database: databaseStatus,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  };
};

module.exports = {
  getHealthStatus,
};
