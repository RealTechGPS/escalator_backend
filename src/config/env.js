import 'dotenv/config';

const REQUIRED_ENV_VARS = ['PORT', 'DATABASE_URL', 'JWT_SECRET', 'JWT_EXPIRES_IN'];

for (const key of REQUIRED_ENV_VARS) {
  const value = process.env[key];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const port = Number.parseInt(process.env.PORT, 10);
if (Number.isNaN(port) || port <= 0) {
  throw new Error('Environment variable PORT must be a positive integer.');
}

// Convert JWT duration (e.g. "7d", "12h", "30m", "60s", or numeric seconds) to ms for cookie maxAge.
const parseDurationToMs = (value) => {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000;
  }

  const match = /^(\d+)(s|m|h|d)$/i.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid JWT_EXPIRES_IN format: "${value}". Use formats like 7d, 12h, 30m, 60s.`);
  }

  const amount = Number.parseInt(match[1], 10);
  const unitMultipliers = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };

  return amount * unitMultipliers[match[2].toLowerCase()];
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port,
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN.trim(),
  cookieMaxAgeMs: parseDurationToMs(process.env.JWT_EXPIRES_IN),
  cookieName: 'token',
};
