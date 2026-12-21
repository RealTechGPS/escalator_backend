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

const DEFAULT_MEDIA_BASE_PATH = '/ftp/RTGAIESC';

function normalizeBasePath(basePath) {
  const raw = typeof basePath === 'string' && basePath.trim()
    ? basePath.trim()
    : (typeof process.env.MEDIA_BASE_PATH === 'string' && process.env.MEDIA_BASE_PATH.trim()
      ? process.env.MEDIA_BASE_PATH.trim()
      : DEFAULT_MEDIA_BASE_PATH);
  return raw.replace(/\/+$/, '');
}

function logMediaPathRejected(reasonCode, deviceId, eventId, fieldName) {
  console.warn(
    `[Consumer] ${reasonCode} (deviceId="${deviceId || 'unknown'}", eventId="${eventId || 'unknown'}", field="${fieldName}")`
  );
}

function sanitizeRelativeMediaPath(rawPath, fieldName, logContext = '', meta = {}) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.split('/').some((seg) => seg === '..') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    if (meta && (meta.deviceId || meta.eventId)) {
      logMediaPathRejected('MEDIA_PATH_REJECTED', meta.deviceId, meta.eventId, fieldName);
    } else {
      console.warn(`[Consumer] MEDIA_PATH_REJECTED (field="${fieldName}")${logContext}`);
    }
    return null;
  }

  return trimmed;
}

/**
 * Normalize a device-supplied media path into a safe relative path.
 * Accepts absolute paths ONLY when they start with `<basePath>/<deviceId>/`
 * (comparing deviceId case-insensitively while preserving the real suffix casing).
 * Returns `{ path: string | null, reason: string | null }`.
 */
function normalizeMediaPathWithReason(rawPath, options = {}) {
  const {
    basePath,
    deviceId = '',
    eventId = '',
    fieldName = 'media',
    logContext = '',
    silent = false,
  } = options;

  if (typeof rawPath !== 'string') return { path: null, reason: 'MISSING_PATH' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { path: null, reason: 'EMPTY_PATH' };

  if (
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.split('/').some((seg) => seg === '..')
  ) {
    if (!silent) logMediaPathRejected('MEDIA_PATH_REJECTED', deviceId, eventId, fieldName);
    return { path: null, reason: 'UNSAFE_PATH' };
  }

  let candidate = trimmed;

  if (candidate.startsWith('/')) {
    const cleanBase = normalizeBasePath(basePath);
    const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
    if (!cleanBase.startsWith('/') || !cleanDeviceId || cleanDeviceId.includes('/')) {
      if (!silent) logMediaPathRejected('MEDIA_PATH_REJECTED', deviceId, eventId, fieldName);
      return { path: null, reason: 'ABSOLUTE_OUTSIDE_BASE' };
    }

    const expectedPrefix = `${cleanBase}/${cleanDeviceId}/`;
    if (!candidate.toLowerCase().startsWith(expectedPrefix.toLowerCase())) {
      if (!silent) logMediaPathRejected('MEDIA_PATH_REJECTED', deviceId, eventId, fieldName);
      return { path: null, reason: 'ABSOLUTE_OUTSIDE_BASE' };
    }

    // Strip prefix using exact length so original file/folder casing is preserved verbatim.
    candidate = candidate.slice(expectedPrefix.length);
  }

  if (
    !candidate ||
    candidate === '.' ||
    candidate.startsWith('/') ||
    candidate.includes('\0') ||
    candidate.includes('\\') ||
    candidate.split('/').some((seg) => seg === '..')
  ) {
    if (!silent) logMediaPathRejected('MEDIA_PATH_REJECTED', deviceId, eventId, fieldName);
    return { path: null, reason: 'EMPTY_AFTER_NORMALIZE' };
  }

  return { path: candidate, reason: null };
}

function normalizeMediaPath(rawPath, options = {}) {
  return normalizeMediaPathWithReason(rawPath, options).path;
}

function resolveMediaPathWithReason(payload, kind, logContext = '', options = {}) {
  const details = payload[`${kind}_details`];
  const deviceId = options.deviceId || (typeof payload.device_id === 'string' ? payload.device_id.trim() : '');
  const eventId = options.eventId || (typeof payload.event_id === 'string' ? payload.event_id.trim() : '');
  const basePath = options.basePath;
  const silent = Boolean(options.silent);

  if (details !== undefined && details !== null) {
    if (typeof details !== 'object' || Array.isArray(details)) {
      return { path: null, reason: 'INVALID_DETAILS' };
    }
    if (details.upload_status !== 'success') {
      return { path: null, reason: 'UPLOAD_STATUS_NOT_SUCCESS' };
    }

    if (typeof details.upload_path === 'string' && details.upload_path.trim()) {
      return normalizeMediaPathWithReason(details.upload_path, {
        basePath,
        deviceId,
        eventId,
        fieldName: `${kind}_details.upload_path`,
        logContext,
        silent,
      });
    }

    const dir = typeof details.upload_directory === 'string' ? details.upload_directory.trim() : '';
    const file = typeof details.filename === 'string' ? details.filename.trim() : '';
    if (!file) return { path: null, reason: 'MISSING_FILENAME' };

    if (!dir) {
      return normalizeMediaPathWithReason(file, {
        basePath,
        deviceId,
        eventId,
        fieldName: `${kind}_details.filename`,
        logContext,
        silent,
      });
    }

    const combined = `${dir.replace(/\/+$/, '')}/${file.replace(/^\/+/, '')}`;
    return normalizeMediaPathWithReason(combined, {
      basePath,
      deviceId,
      eventId,
      fieldName: `${kind}_details`,
      logContext,
      silent,
    });
  }

  if (payload.upload_status === 'success' && typeof payload[kind] === 'string' && payload[kind].trim()) {
    return normalizeMediaPathWithReason(payload[kind], {
      basePath,
      deviceId,
      eventId,
      fieldName: kind,
      logContext,
      silent,
    });
  }

  if (typeof payload[kind] === 'string' && payload[kind].trim() && payload.upload_status !== 'success') {
    return { path: null, reason: 'UPLOAD_STATUS_NOT_SUCCESS' };
  }

  return { path: null, reason: 'MISSING_MEDIA' };
}

function resolveMediaPath(payload, kind, logContext = '', options = {}) {
  return resolveMediaPathWithReason(payload, kind, logContext, options).path;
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

function parseEscalatorEventMessage(envelope, topic, receivedAt, options = {}) {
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
    imagePath: resolveMediaPath(data, 'image', logContext, {
      basePath: options.mediaBasePath,
      deviceId,
      eventId,
    }),
    videoPath: resolveMediaPath(data, 'video', logContext, {
      basePath: options.mediaBasePath,
      deviceId,
      eventId,
    }),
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
  normalizeMediaPath,
  normalizeMediaPathWithReason,
  resolveMediaPath,
  resolveMediaPathWithReason,
  parseTopicDeviceId,
  parseEscalatorEventMessage,
  parseEscalatorResponseMessage,
};
