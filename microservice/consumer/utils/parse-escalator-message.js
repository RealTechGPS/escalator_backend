const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const POSTGRES_CONNECTION_SQLSTATES = new Set([
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

function isConnectionError(error) {
  if (!error) return false;
  const code = typeof error.code === 'string' ? error.code : '';
  if (CONNECTION_ERROR_CODES.has(code)) return true;
  if (code.startsWith('08') || POSTGRES_CONNECTION_SQLSTATES.has(code)) return true;

  const message = String(error.message || '').toLowerCase();
  if (
    message.includes('timeout exceeded when trying to connect') ||
    message.includes('connection terminated unexpectedly') ||
    message.includes('connection ended unexpectedly') ||
    message.includes('cannot use a pool after calling end') ||
    message.includes('client has encountered a connection error') ||
    message.includes('channel closed') ||
    message.includes('connection closed')
  ) {
    return true;
  }

  return false;
}

const VALID_RESPONSE_STATUSES = new Set([
  'RECEIVED',
  'ACCEPTED',
  'PROCESSING',
  'SUCCESS',
  'REJECTED',
  'FAILED',
  'EXPIRED',
]);

/**
 * Parse a timestamp sent by a hardware device.
 *
 * Assumption: timestamps without an explicit timezone indicator (no trailing 'Z'
 * or numeric UTC offset) are interpreted as UTC, matching PostgreSQL storage via Prisma.
 * If the timestamp cannot be parsed into a valid Date, fallbackDate (receive time) is used.
 */
function parseDeviceTime(rawTimestamp, fallbackDate = new Date(), logContext = '') {
  const safeFallback = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
    ? fallbackDate
    : new Date();

  if (rawTimestamp instanceof Date) {
    if (!Number.isNaN(rawTimestamp.getTime())) {
      return rawTimestamp;
    }
    console.warn(`[Consumer] Invalid Date object timestamp${logContext}, falling back to receive time`);
    return safeFallback;
  }

  if (typeof rawTimestamp !== 'string' || !rawTimestamp.trim()) {
    console.warn(`[Consumer] Empty or non-string timestamp${logContext}, falling back to receive time`);
    return safeFallback;
  }

  let normalized = rawTimestamp.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(normalized)) {
    normalized = `${normalized.replace(' ', 'T')}Z`;
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    console.warn(`[Consumer] Unparseable timestamp "${rawTimestamp}"${logContext}, falling back to receive time`);
    return safeFallback;
  }

  return parsed;
}

function sanitizeRelativeMediaPath(rawPath, fieldName, logContext = '') {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    console.warn(`[Consumer] Rejected unsafe ${fieldName} path${logContext}`);
    return null;
  }

  return trimmed;
}

function resolveMediaPath(payload, kind, logContext = '') {
  const details = payload[`${kind}_details`];

  if (details !== undefined && details !== null) {
    if (typeof details !== 'object' || Array.isArray(details)) {
      return null;
    }
    if (details.upload_status !== 'success') {
      return null;
    }

    if (typeof details.upload_path === 'string' && details.upload_path.trim()) {
      return sanitizeRelativeMediaPath(details.upload_path, `${kind}_details.upload_path`, logContext);
    }

    const dir = typeof details.upload_directory === 'string' ? details.upload_directory.trim() : '';
    const file = typeof details.filename === 'string' ? details.filename.trim() : '';
    if (!file) return null;

    if (!dir) {
      return sanitizeRelativeMediaPath(file, `${kind}_details.filename`, logContext);
    }

    const combined = `${dir.replace(/\/+$/, '')}/${file.replace(/^\/+/, '')}`;
    return sanitizeRelativeMediaPath(combined, `${kind}_details`, logContext);
  }

  if (payload.upload_status === 'success' && typeof payload[kind] === 'string' && payload[kind].trim()) {
    return sanitizeRelativeMediaPath(payload[kind], kind, logContext);
  }

  return null;
}

function parseTopicDeviceId(topic, expectedSuffix) {
  if (typeof topic !== 'string') return null;
  const parts = topic.split('/');
  if (parts.length !== 2) return null;
  const [deviceId, suffix] = parts;
  if (!deviceId || !deviceId.trim() || suffix !== expectedSuffix) return null;
  return deviceId.trim();
}

function safeParseJson(rawString) {
  if (typeof rawString !== 'string') return null;
  try {
    const parsed = JSON.parse(rawString);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseEscalatorEventMessage(envelope, topic, receivedAt) {
  const rawString = typeof envelope?.payload === 'string' ? envelope.payload : null;
  const data = safeParseJson(rawString);
  if (!data) {
    console.warn(`[Consumer] Invalid event JSON on topic "${topic}"`);
    return null;
  }

  const deviceId = typeof data.device_id === 'string' ? data.device_id.trim() : '';
  const eventId = typeof data.event_id === 'string' ? data.event_id.trim() : '';
  const hasTimestamp = data.timestamp !== undefined && data.timestamp !== null && String(data.timestamp).trim() !== '';
  const scenarioNum = Number(data.scenario);

  if (!deviceId || !eventId || !hasTimestamp || !Number.isInteger(scenarioNum)) {
    console.warn(`[Consumer] Missing required event fields on topic "${topic}" (device_id=${deviceId || 'missing'}, event_id=${eventId || 'missing'})`);
    return null;
  }

  const topicDeviceId = parseTopicDeviceId(topic, 'events');
  if (!topicDeviceId || topicDeviceId !== deviceId) {
    console.warn(`[Consumer] Event topic/payload device_id mismatch on topic "${topic}" (payload device_id=${deviceId})`);
    return null;
  }

  const logContext = ` (topic="${topic}", deviceId="${deviceId}", eventId="${eventId}")`;
  const receiveDate = receivedAt ? new Date(receivedAt) : new Date();
  const occurredAt = parseDeviceTime(data.timestamp, receiveDate, logContext);

  return {
    topic,
    deviceId,
    eventId,
    scenario: scenarioNum,
    operatingMode: typeof data.operating_mode === 'string' && data.operating_mode.trim()
      ? data.operating_mode.trim().toLowerCase()
      : null,
    title: typeof data.scenario_name === 'string' && data.scenario_name.trim()
      ? data.scenario_name.trim()
      : null,
    description: typeof data.scenario_description === 'string' && data.scenario_description.trim()
      ? data.scenario_description.trim()
      : null,
    imagePath: resolveMediaPath(data, 'image', logContext),
    videoPath: resolveMediaPath(data, 'video', logContext),
    occurredAt,
    rawPayload: data,
  };
}

function parseEscalatorResponseMessage(envelope, topic, receivedAt) {
  const rawString = typeof envelope?.payload === 'string' ? envelope.payload : null;
  const data = safeParseJson(rawString);
  if (!data) {
    console.warn(`[Consumer] Invalid response JSON on topic "${topic}"`);
    return null;
  }

  const deviceId = typeof data.device_id === 'string' ? data.device_id.trim() : '';
  const requestId = typeof data.request_id === 'string' ? data.request_id.trim() : '';
  const status = typeof data.status === 'string' ? data.status.trim().toUpperCase() : '';

  if (!deviceId || !requestId || !VALID_RESPONSE_STATUSES.has(status)) {
    console.warn(`[Consumer] Invalid or missing response fields on topic "${topic}" (device_id=${deviceId || 'missing'}, request_id=${requestId || 'missing'})`);
    return null;
  }

  const topicDeviceId = parseTopicDeviceId(topic, 'responses');
  if (!topicDeviceId || topicDeviceId !== deviceId) {
    console.warn(`[Consumer] Response topic/payload device_id mismatch on topic "${topic}" (payload device_id=${deviceId})`);
    return null;
  }

  const logContext = ` (topic="${topic}", deviceId="${deviceId}", requestId="${requestId}")`;
  const receiveDate = receivedAt ? new Date(receivedAt) : new Date();
  const respondedAt = data.timestamp !== undefined && data.timestamp !== null && String(data.timestamp).trim() !== ''
    ? parseDeviceTime(data.timestamp, receiveDate, logContext)
    : receiveDate;

  return {
    topic,
    deviceId,
    requestId,
    command: typeof data.command === 'string' ? data.command.trim() : null,
    status,
    step: typeof data.step === 'string' && data.step.trim() ? data.step.trim() : null,
    errorCode: typeof data.error_code === 'string' && data.error_code.trim() ? data.error_code.trim() : null,
    respondedAt,
    health: data.health && typeof data.health === 'object' && !Array.isArray(data.health) ? data.health : null,
    url: typeof data.url === 'string' && data.url.trim() ? data.url.trim() : null,
    expiresInSeconds: Number.isFinite(Number(data.expires_in_seconds)) && Number(data.expires_in_seconds) > 0
      ? Number(data.expires_in_seconds)
      : null,
    tunnelStatus: typeof data.tunnel_status === 'string' && data.tunnel_status.trim()
      ? data.tunnel_status.trim()
      : null,
    note: typeof data.note === 'string' && data.note.trim() ? data.note.trim() : null,
  };
}

module.exports = {
  isConnectionError,
  parseDeviceTime,
  sanitizeRelativeMediaPath,
  resolveMediaPath,
  parseTopicDeviceId,
  parseEscalatorEventMessage,
  parseEscalatorResponseMessage,
};
