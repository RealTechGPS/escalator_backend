require('dotenv').config();

function optionalString(name, fallback = '') {
  const value = process.env[name];
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return value;
}

function requiredString(name) {
  const value = process.env[name];
  if (!value || !String(value).trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return String(value).trim();
}

function parsePositiveInt(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (defaultValue !== undefined) return defaultValue;
    throw new Error(`Missing required integer environment variable: ${name}`);
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return num;
}

function parsePositiveNumber(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Environment variable ${name} must be a positive number`);
  }
  return num;
}

function validateSeverity(name, defaultValue) {
  const value = optionalString(name, defaultValue).trim().toUpperCase();
  if (!['INFO', 'WARNING', 'CRITICAL'].includes(value)) {
    throw new Error(`Environment variable ${name} must be INFO, WARNING, or CRITICAL`);
  }
  return value;
}

function validateTimeZone(name, defaultValue) {
  const tz = optionalString(name, defaultValue).trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
  } catch {
    throw new Error(`Environment variable ${name} is not a valid IANA time zone: ${tz}`);
  }
  return tz;
}

function getCommonRabbitConfig() {
  return {
    url: requiredString('RABBITMQ_URL'),
    exchange: optionalString('RABBITMQ_EXCHANGE', 'escalator.mqtt').trim(),
    eventsQueue: optionalString('RABBITMQ_EVENTS_QUEUE', 'escalator.events').trim(),
    responsesQueue: optionalString('RABBITMQ_RESPONSES_QUEUE', 'escalator.responses').trim(),
    notifyExchange: optionalString('RABBITMQ_NOTIFY_EXCHANGE', 'escalator.notify').trim(),
    notifyQueue: optionalString('RABBITMQ_NOTIFY_QUEUE', 'escalator.notifications').trim(),
    prefetch: parsePositiveInt('RABBITMQ_PREFETCH', 50),
  };
}

function loadProducerConfig() {
  return {
    mqtt: {
      host: requiredString('MQTT_HOST'),
      port: parsePositiveInt('MQTT_PORT'),
      username: optionalString('MQTT_USERNAME', '') || undefined,
      password: optionalString('MQTT_PASSWORD', '') || undefined,
      clientId: requiredString('MQTT_CLIENT_ID'),
      eventsTopic: optionalString('MQTT_EVENTS_TOPIC', '+/events').trim(),
      responsesTopic: optionalString('MQTT_RESPONSES_TOPIC', '+/responses').trim(),
    },
    rabbitmq: getCommonRabbitConfig(),
    debugLog: process.env.DEBUG_LOG === 'true',
  };
}

function loadConsumerConfig() {
  const mediaBasePath = optionalString('MEDIA_BASE_PATH', '/ftp/RTGAIESC').trim().replace(/\/+$/, '') || '/ftp/RTGAIESC';
  return {
    databaseUrl: requiredString('DATABASE_URL'),
    rabbitmq: getCommonRabbitConfig(),
    maintenanceAutoClearHours: parsePositiveNumber('MAINTENANCE_AUTO_CLEAR_HOURS', 4),
    mediaBasePath,
    debugLog: process.env.DEBUG_LOG === 'true',
  };
}

function loadNotifierConfig() {
  const smtpHost = optionalString('SMTP_HOST', '').trim();
  const smtpPortRaw = optionalString('SMTP_PORT', '').trim();
  const smtpPort = smtpPortRaw ? parsePositiveInt('SMTP_PORT') : 587;
  const smtpUser = optionalString('SMTP_USER', '').trim();
  const smtpPass = optionalString('SMTP_PASS', '');
  const smtpFrom = optionalString('SMTP_FROM', '').trim();

  const smsApiUrl = optionalString('SMS_API_URL', '').trim();
  const smsAuthKey = optionalString('SMS_AUTH_KEY', '').trim();
  const smsSenderId = optionalString('SMS_SENDER_ID', '').trim();
  const smsTemplate = optionalString('SMS_TEMPLATE', '').trim();

  return {
    databaseUrl: requiredString('DATABASE_URL'),
    rabbitmq: getCommonRabbitConfig(),
    notifyMinSeverity: validateSeverity('NOTIFY_MIN_SEVERITY', 'WARNING'),
    notifyTimezone: validateTimeZone('NOTIFY_TIMEZONE', 'Asia/Kolkata'),
    firebaseServiceAccountPath: optionalString(
      'FIREBASE_SERVICE_ACCOUNT_PATH',
      'notification/config/firebase/escalator-notification.json'
    ).trim(),
    fcmChannelId: optionalString('FCM_CHANNEL_ID', 'escalator_alerts').trim(),
    smtp: {
      host: smtpHost,
      port: smtpPort,
      user: smtpUser,
      pass: smtpPass,
      from: smtpFrom,
      enabled: Boolean(smtpHost && smtpFrom && (!smtpUser || smtpPass)),
    },
    sms: {
      apiUrl: smsApiUrl,
      authKey: smsAuthKey,
      senderId: smsSenderId,
      template: smsTemplate,
      enabled: Boolean(smsApiUrl && smsAuthKey && smsSenderId && smsTemplate),
    },
    debugLog: process.env.DEBUG_LOG === 'true',
  };
}

function loadCommandPublisherConfig() {
  const commandToken = requiredString('MQTT_COMMAND_TOKEN');
  const producerClientId = optionalString('MQTT_CLIENT_ID', '').trim();
  const commandClientId = optionalString(
    'MQTT_COMMAND_CLIENT_ID',
    'escalator-command-publisher'
  ).trim();

  if (!commandClientId) {
    throw new Error('Environment variable MQTT_COMMAND_CLIENT_ID cannot be empty');
  }
  if (producerClientId && commandClientId === producerClientId) {
    throw new Error(
      'Environment variable MQTT_COMMAND_CLIENT_ID must differ from MQTT_CLIENT_ID'
    );
  }

  return {
    databaseUrl: requiredString('DATABASE_URL'),
    mqtt: {
      host: requiredString('MQTT_HOST'),
      port: parsePositiveInt('MQTT_PORT'),
      username: optionalString('MQTT_USERNAME', '') || undefined,
      password: optionalString('MQTT_PASSWORD', '') || undefined,
      clientId: commandClientId,
      commandToken,
    },
    rabbitmq: {
      url: requiredString('RABBITMQ_URL'),
      commandExchange: optionalString('RABBITMQ_COMMAND_EXCHANGE', 'escalator.commands').trim(),
      commandQueue: optionalString('RABBITMQ_COMMAND_QUEUE', 'escalator.commands').trim(),
    },
    debugLog: process.env.DEBUG_LOG === 'true',
  };
}

module.exports = {
  loadProducerConfig,
  loadConsumerConfig,
  loadNotifierConfig,
  loadCommandPublisherConfig,
};
