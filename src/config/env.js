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

const parseOptionalPositiveInt = (name, defaultValue) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Environment variable ${name} must be a positive integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer.`);
  }
  return parsed;
};

const sftpHost = (process.env.SFTP_HOST || '').trim();
const sftpUsername = (process.env.SFTP_USERNAME || '').trim();
const sftpPassword = process.env.SFTP_PASSWORD || '';
const sftpBasePath = (process.env.SFTP_BASE_PATH || '/ftp/RTGAIESC').trim() || '/ftp/RTGAIESC';
const sftpImageDir = (process.env.SFTP_IMAGE_DIR || 'Images').trim() || 'Images';
const sftpVideoDir = (process.env.SFTP_VIDEO_DIR || 'Videos').trim() || 'Videos';
const sftpHostKeySha256 = (process.env.SFTP_HOST_KEY_SHA256 || '').trim();
const sftpEnabled = Boolean(sftpHost && sftpUsername && sftpPassword);

if (sftpEnabled && !sftpHostKeySha256) {
  console.warn(
    'Warning: SFTP_HOST_KEY_SHA256 is not set. SFTP host key verification is disabled.'
  );
}

const rabbitmqUrl = (process.env.RABBITMQ_URL || '').trim();
const rabbitmqCommandExchange =
  (process.env.RABBITMQ_COMMAND_EXCHANGE || 'escalator.commands').trim() || 'escalator.commands';
const rabbitmqCommandQueue =
  (process.env.RABBITMQ_COMMAND_QUEUE || 'escalator.commands').trim() || 'escalator.commands';
const commandResponseTimeoutSeconds = parseOptionalPositiveInt(
  'COMMAND_RESPONSE_TIMEOUT_SECONDS',
  60
);

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port,
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN.trim(),
  cookieMaxAgeMs: parseDurationToMs(process.env.JWT_EXPIRES_IN),
  cookieName: 'token',
  rabbitmq: {
    url: rabbitmqUrl,
    commandExchange: rabbitmqCommandExchange,
    commandQueue: rabbitmqCommandQueue,
  },
  commandResponseTimeoutSeconds,
  sftp: {
    enabled: sftpEnabled,
    host: sftpHost,
    port: parseOptionalPositiveInt('SFTP_PORT', 22),
    username: sftpUsername,
    password: sftpPassword,
    basePath: sftpBasePath,
    imageDir: sftpImageDir,
    videoDir: sftpVideoDir,
    timeoutMs: parseOptionalPositiveInt('SFTP_TIMEOUT_MS', 10000),
    maxConnections: parseOptionalPositiveInt('SFTP_MAX_CONNECTIONS', 5),
    queueWaitMs: parseOptionalPositiveInt('SFTP_QUEUE_WAIT_MS', 10000),
    hostKeySha256: sftpHostKeySha256,
  },
};
