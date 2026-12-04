const dotenv = require('dotenv');

dotenv.config();

const parsePort = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? fallback : parsed;
};

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port: parsePort(process.env.PORT, 5000),
  databaseUrl: process.env.DATABASE_URL || '',
};

module.exports = env;
