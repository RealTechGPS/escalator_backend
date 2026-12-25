import crypto from 'node:crypto';
import path from 'node:path';
import { Client } from 'ssh2';
import { env } from '../config/env.js';

const CONTENT_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
};

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.mkv']);
const SAFE_MEDIA_NAME_REGEX = /^[A-Za-z0-9._ \-()]+$/;
const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;

const hasControlChar = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const DEFAULT_IDLE_TIMEOUT_MS = 20000;
const DEFAULT_STREAMS_PER_CONNECTION = 8;
const MEDIA_LIST_CACHE_TTL_MS = 30000;
const MEDIA_LIST_CACHE_MAX_ENTRIES = 100;
const MEDIA_LIST_MAX_FILES = 50000;

/** @type {Array<object>} */
const poolEntries = [];
/** @type {Array<object>} */
const waitQueue = [];
let activeSlots = 0;

/** @type {Map<string, { files: Array<object>, truncated: boolean, expiresAt: number }>} */
const mediaListCache = new Map();

export const getActiveSftpConnections = () =>
  poolEntries.filter((entry) => !entry.closed).length;

export const getSftpPoolStats = () => ({
  connections: poolEntries.filter((entry) => !entry.closed).length,
  activeSlots,
  queued: waitQueue.length,
});

export const clearMediaListCache = () => {
  mediaListCache.clear();
};

export const closeSftpPool = () => {
  while (waitQueue.length > 0) {
    const waiter = waitQueue.shift();
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.reject(Object.assign(new Error('SFTP pool closed'), { code: 'SFTP_CLOSED' }));
  }

  const entries = poolEntries.splice(0, poolEntries.length);
  for (const entry of entries) {
    destroyPoolEntry(entry);
  }
  activeSlots = 0;
};

const hasUnsafeSegmentOrChars = (value) => {
  if (typeof value !== 'string') return true;
  if (value.length === 0 || value.includes('\0') || value.includes('\\')) return true;
  if (WINDOWS_DRIVE_REGEX.test(value)) return true;
  const segments = value.split('/');
  return segments.some((seg) => seg === '..');
};

/**
 * Validate a single media filename segment for gallery listing & streaming.
 * Returns { valid: true, kind, contentType } or { valid: false }.
 */
export const isValidMediaFileName = (name, expectedKind) => {
  if (typeof name !== 'string' || !name) return { valid: false };
  if (
    name.startsWith('.') ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name.includes('\0') ||
    hasControlChar(name) ||
    !SAFE_MEDIA_NAME_REGEX.test(name)
  ) {
    return { valid: false };
  }

  const ext = path.posix.extname(name).toLowerCase();
  let detectedKind;
  if (IMAGE_EXTENSIONS.has(ext)) {
    detectedKind = 'image';
  } else if (VIDEO_EXTENSIONS.has(ext)) {
    detectedKind = 'video';
  } else {
    return { valid: false };
  }

  if (expectedKind && detectedKind !== expectedKind) {
    return { valid: false };
  }

  return {
    valid: true,
    kind: detectedKind,
    contentType: CONTENT_TYPES[ext] || 'application/octet-stream',
  };
};

/**
 * Build a safe RFC 5987 Content-Disposition header from a validated filename only.
 */
export const buildContentDisposition = (kind, validatedName) => {
  if (kind !== 'attachment') return 'inline';
  const asciiFallback = String(validatedName).replace(/"/g, '');
  const encoded = encodeURIComponent(validatedName).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
};

/**
 * Resolve a safe absolute SFTP path strictly inside `<basePath>/<serialNo>/`.
 * Never accepts client-supplied paths or filenames.
 */
export const resolveAlertMediaPath = ({
  basePath = env.sftp.basePath,
  serialNo,
  storedPath,
  mediaDir,
  imageDir = env.sftp.imageDir,
  videoDir = env.sftp.videoDir,
}) => {
  if (typeof basePath !== 'string' || !basePath.trim()) return null;
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;
  if (typeof storedPath !== 'string') return null;

  const trimmedBase = basePath.trim().replace(/\/+$/, '');
  const trimmedSerial = serialNo.trim();
  const trimmedStored = storedPath.trim();

  if (
    !trimmedBase.startsWith('/') ||
    trimmedBase.includes('\0') ||
    trimmedBase.includes('\\') ||
    WINDOWS_DRIVE_REGEX.test(trimmedBase) ||
    trimmedBase.split('/').some((seg) => seg === '..')
  ) {
    return null;
  }

  if (
    trimmedSerial.includes('/') ||
    hasUnsafeSegmentOrChars(trimmedSerial) ||
    trimmedSerial === '.' ||
    trimmedSerial === '..'
  ) {
    return null;
  }

  if (
    !trimmedStored ||
    trimmedStored.startsWith('/') ||
    hasUnsafeSegmentOrChars(trimmedStored) ||
    trimmedStored.includes('..')
  ) {
    return null;
  }

  const cleanBase = path.posix.normalize(trimmedBase).replace(/\/+$/, '');
  const devicePrefix = `${cleanBase}/${trimmedSerial}/`;

  // Strip leading "./" segments if any, without loosening absolute/traversal rejection.
  let relative = path.posix.normalize(trimmedStored).replace(/^(\.\/)+/, '');
  if (!relative || relative === '.' || relative.startsWith('/') || relative.includes('..')) {
    return null;
  }

  // Strip one leading "<serialNo>/" segment case-insensitively so the serial number is not doubled.
  // Final containment check below remains strict and case-sensitive against the DB serialNo.
  if (relative.toLowerCase().startsWith(`${trimmedSerial.toLowerCase()}/`)) {
    relative = relative.slice(trimmedSerial.length + 1);
    if (!relative || relative === '.' || relative.startsWith('/')) {
      return null;
    }
  }

  const cleanImageDir = String(imageDir || 'Images').trim().replace(/^\/+|\/+$/g, '');
  const cleanVideoDir = String(videoDir || 'Videos').trim().replace(/^\/+|\/+$/g, '');
  const cleanMediaDir = String(mediaDir || cleanImageDir).trim().replace(/^\/+|\/+$/g, '');

  const startsWithConfiguredDir =
    (cleanImageDir && relative.startsWith(`${cleanImageDir}/`)) ||
    (cleanVideoDir && relative.startsWith(`${cleanVideoDir}/`));

  let targetRelative = relative;
  if (!startsWithConfiguredDir && !relative.includes('/')) {
    targetRelative = `${cleanMediaDir}/${relative}`;
  }

  const resolved = path.posix.normalize(`${devicePrefix}${targetRelative}`);
  if (!resolved.startsWith(devicePrefix) || resolved === devicePrefix) {
    return null;
  }

  return resolved;
};

/**
 * Resolve a safe gallery path strictly inside `<basePath>/<serialNo>/<mediaDir>/<name>`.
 */
export const resolveGalleryMediaPath = ({
  basePath = env.sftp.basePath,
  serialNo,
  kind,
  name,
  imageDir = env.sftp.imageDir,
  videoDir = env.sftp.videoDir,
}) => {
  if (kind !== 'image' && kind !== 'video') return null;
  const check = isValidMediaFileName(name, kind);
  if (!check.valid) return null;

  if (typeof basePath !== 'string' || !basePath.trim()) return null;
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;

  const trimmedBase = basePath.trim().replace(/\/+$/, '');
  const trimmedSerial = serialNo.trim();

  if (
    !trimmedBase.startsWith('/') ||
    hasUnsafeSegmentOrChars(trimmedBase) ||
    trimmedSerial.includes('/') ||
    hasUnsafeSegmentOrChars(trimmedSerial) ||
    trimmedSerial === '.' ||
    trimmedSerial === '..'
  ) {
    return null;
  }

  const rawDir = kind === 'image' ? imageDir || 'Images' : videoDir || 'Videos';
  const cleanDir = String(rawDir).trim().replace(/^\/+|\/+$/g, '');
  if (!cleanDir || hasUnsafeSegmentOrChars(cleanDir) || cleanDir.includes('/')) {
    return null;
  }

  const cleanBase = path.posix.normalize(trimmedBase).replace(/\/+$/, '');
  const folderPrefix = `${cleanBase}/${trimmedSerial}/${cleanDir}/`;
  const resolved = path.posix.normalize(`${folderPrefix}${name}`);

  if (!resolved.startsWith(folderPrefix) || resolved === folderPrefix) {
    return null;
  }

  return resolved;
};

export const resolveGalleryFolderPath = ({
  basePath = env.sftp.basePath,
  serialNo,
  kind,
  imageDir = env.sftp.imageDir,
  videoDir = env.sftp.videoDir,
}) => {
  if (kind !== 'image' && kind !== 'video') return null;
  if (typeof basePath !== 'string' || !basePath.trim()) return null;
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;

  const trimmedBase = basePath.trim().replace(/\/+$/, '');
  const trimmedSerial = serialNo.trim();

  if (
    !trimmedBase.startsWith('/') ||
    hasUnsafeSegmentOrChars(trimmedBase) ||
    trimmedSerial.includes('/') ||
    hasUnsafeSegmentOrChars(trimmedSerial) ||
    trimmedSerial === '.' ||
    trimmedSerial === '..'
  ) {
    return null;
  }

  const rawDir = kind === 'image' ? imageDir || 'Images' : videoDir || 'Videos';
  const cleanDir = String(rawDir).trim().replace(/^\/+|\/+$/g, '');
  if (!cleanDir || hasUnsafeSegmentOrChars(cleanDir) || cleanDir.includes('/')) {
    return null;
  }

  const cleanBase = path.posix.normalize(trimmedBase).replace(/\/+$/, '');
  return `${cleanBase}/${trimmedSerial}/${cleanDir}`;
};

export const getContentType = (remotePath) => {
  const ext = path.posix.extname(String(remotePath || '')).toLowerCase();
  return CONTENT_TYPES[ext] || 'application/octet-stream';
};

/**
 * Parse an HTTP single byte Range header.
 * Returns null if absent, { start, end } if valid, or { invalid: true } if unsatisfiable/unsupported.
 */
export const parseRangeHeader = (rangeHeader, fileSize) => {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  if (!Number.isInteger(fileSize) || fileSize < 0) return { invalid: true };

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { invalid: true };

  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return { invalid: true };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { invalid: true };

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };
  if (fileSize === 0) return { invalid: true };

  let start;
  let end;

  if (!rawStart) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { invalid: true };
    }
    start = Math.max(0, fileSize - suffixLength);
    end = fileSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
      return { invalid: true };
    }
    if (rawEnd) {
      end = Number.parseInt(rawEnd, 10);
      if (!Number.isSafeInteger(end) || end < start) {
        return { invalid: true };
      }
      end = Math.min(end, fileSize - 1);
    } else {
      end = fileSize - 1;
    }
  }

  return { start, end };
};

/**
 * Parse SHA-256 fingerprint into a 32-byte Buffer.
 * Accepts hex (with or without colons) or base64, with or without "SHA256:" prefix.
 */
export const parseHostKeyFingerprint = (rawFingerprint) => {
  if (typeof rawFingerprint !== 'string') return null;
  let cleaned = rawFingerprint.trim();
  if (!cleaned) return null;

  if (/^SHA256:/i.test(cleaned)) {
    cleaned = cleaned.slice(7).trim();
  }
  if (!cleaned) return null;

  const hexCandidate = cleaned.replace(/:/g, '');
  if (/^[0-9a-fA-F]{64}$/.test(hexCandidate)) {
    return Buffer.from(hexCandidate, 'hex');
  }

  if (/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    const padded = cleaned.padEnd(Math.ceil(cleaned.length / 4) * 4, '=');
    const decoded = Buffer.from(padded, 'base64');
    if (decoded.length === 32) {
      return decoded;
    }
  }

  return null;
};

const verifyHostKey = (key, expectedBuffer) => {
  if (!expectedBuffer || !Buffer.isBuffer(key)) return false;
  const actual = crypto.createHash('sha256').update(key).digest();
  if (actual.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(actual, expectedBuffer);
};

const isSftpNotFound = (err) => err?.code === 2 || /no such file/i.test(String(err?.message || ''));

const classifySftpError = (err) => {
  if (err?.code === 'SFTP_BUSY') return 'SFTP_BUSY';
  if (err?.code === 'SFTP_HOST_KEY_INVALID') return 'SFTP_HOST_KEY_INVALID';
  if (err?.level === 'client-authentication') return 'SFTP_AUTH_FAILED';
  if (err?.level === 'client-timeout' || err?.code === 'ETIMEDOUT') return 'SFTP_TIMEOUT';
  if (/handshake|host/i.test(String(err?.message || ''))) return 'SFTP_HANDSHAKE_FAILED';
  return 'SFTP_CONNECT_ERROR';
};

const logSftpFailure = (logTag, idLabel, id, code) => {
  console.error(`[${logTag}] ${idLabel}=${id} error=${code}`);
};

const sendJsonError = (res, status, message) => {
  if (!res.headersSent) {
    res.status(status).json({ success: false, message });
  } else if (!res.writableEnded) {
    res.end();
  }
};

const getPoolKey = (sftpConfig) =>
  `${sftpConfig.host}:${sftpConfig.port || 22}:${sftpConfig.username}:${sftpConfig.hostKeySha256 || ''}`;

const destroyPoolEntry = (entry) => {
  if (entry.closed) return;
  entry.closed = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  const idx = poolEntries.indexOf(entry);
  if (idx !== -1) {
    poolEntries.splice(idx, 1);
  }
  try {
    entry.client.end();
  } catch {
    // Ignore close errors.
  }
};

const scheduleIdleClose = (entry) => {
  if (entry.closed || entry.inFlight > 0) return;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
  }
  const idleMs = entry.idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS;
  entry.idleTimer = setTimeout(() => {
    if (entry.inFlight === 0) {
      destroyPoolEntry(entry);
    }
  }, idleMs);
  if (typeof entry.idleTimer.unref === 'function') {
    entry.idleTimer.unref();
  }
};

const createPoolEntry = (sftpConfig) => {
  const timeoutMs = sftpConfig.timeoutMs || 10000;
  let expectedFingerprint = null;
  if (sftpConfig.hostKeySha256) {
    expectedFingerprint = parseHostKeyFingerprint(sftpConfig.hostKeySha256);
    if (!expectedFingerprint) {
      return Promise.reject(
        Object.assign(new Error('Invalid host key fingerprint'), { code: 'SFTP_HOST_KEY_INVALID' })
      );
    }
  }

  const client = new Client();
  const entry = {
    key: getPoolKey(sftpConfig),
    client,
    sftp: null,
    inFlight: 0,
    maxStreams: sftpConfig.maxStreamsPerConnection || DEFAULT_STREAMS_PER_CONNECTION,
    idleTimeoutMs: sftpConfig.idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS,
    idleTimer: null,
    closed: false,
    readyPromise: null,
  };

  poolEntries.push(entry);

  entry.readyPromise = new Promise((resolve, reject) => {
    let settled = false;
    const settleErr = (err) => {
      if (settled) return;
      settled = true;
      destroyPoolEntry(entry);
      reject(err);
    };

    const connectTimer = setTimeout(() => {
      settleErr(Object.assign(new Error('SFTP connection timed out'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    if (typeof connectTimer.unref === 'function') {
      connectTimer.unref();
    }

    client.on('error', (err) => {
      clearTimeout(connectTimer);
      settleErr(err);
    });

    client.on('end', () => {
      clearTimeout(connectTimer);
      destroyPoolEntry(entry);
      if (!settled) {
        settleErr(new Error('SFTP disconnected'));
      }
    });

    client.on('close', () => {
      clearTimeout(connectTimer);
      destroyPoolEntry(entry);
      if (!settled) {
        settleErr(new Error('SFTP closed'));
      }
    });

    client.on('ready', () => {
      client.sftp((sftpErr, sftp) => {
        clearTimeout(connectTimer);
        if (sftpErr) {
          settleErr(sftpErr);
          return;
        }
        if (entry.closed) {
          settleErr(new Error('SFTP closed'));
          return;
        }
        entry.sftp = sftp;
        settled = true;
        resolve(entry);
      });
    });

    const connectOpts = {
      host: sftpConfig.host,
      port: sftpConfig.port || 22,
      username: sftpConfig.username,
      password: sftpConfig.password,
      readyTimeout: timeoutMs,
    };

    if (expectedFingerprint) {
      connectOpts.hostVerifier = (key) => verifyHostKey(key, expectedFingerprint);
    }

    try {
      client.connect(connectOpts);
    } catch (err) {
      clearTimeout(connectTimer);
      settleErr(err);
    }
  });

  return entry.readyPromise;
};

const getMaxSlots = (sftpConfig) => {
  const maxConnections = sftpConfig.maxConnections || 5;
  const maxPerConn = sftpConfig.maxStreamsPerConnection || DEFAULT_STREAMS_PER_CONNECTION;
  return maxConnections * maxPerConn;
};

const findReusableEntry = (key, maxPerConn) =>
  poolEntries.find(
    (entry) => !entry.closed && entry.key === key && entry.inFlight < maxPerConn
  ) || null;

const pumpWaitQueue = () => {
  while (waitQueue.length > 0) {
    const next = waitQueue[0];
    if (next.cancelled) {
      waitQueue.shift();
      continue;
    }
    const maxSlots = getMaxSlots(next.sftpConfig);
    if (activeSlots >= maxSlots) break;
    waitQueue.shift();
    if (next.timer) {
      clearTimeout(next.timer);
      next.timer = null;
    }
    activeSlots += 1;
    next.resolve();
  }
};

const acquireSlot = (sftpConfig, signal) => {
  const maxSlots = getMaxSlots(sftpConfig);
  if (activeSlots < maxSlots && waitQueue.length === 0) {
    activeSlots += 1;
    return Promise.resolve();
  }

  const queueWaitMs =
    typeof sftpConfig.queueWaitMs === 'number' && sftpConfig.queueWaitMs > 0
      ? sftpConfig.queueWaitMs
      : 10000;

  return new Promise((resolve, reject) => {
    const waiter = {
      sftpConfig,
      cancelled: false,
      timer: null,
      resolve,
      reject,
    };

    const onAbort = () => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const idx = waitQueue.indexOf(waiter);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(Object.assign(new Error('Request aborted'), { code: 'ABORTED' }));
    };

    if (signal) {
      if (signal.aborted) {
        reject(Object.assign(new Error('Request aborted'), { code: 'ABORTED' }));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    waiter.resolve = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };

    waiter.timer = setTimeout(() => {
      waiter.cancelled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      const idx = waitQueue.indexOf(waiter);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(Object.assign(new Error('SFTP queue wait timed out'), { code: 'SFTP_BUSY' }));
    }, queueWaitMs);

    if (typeof waiter.timer.unref === 'function') {
      waiter.timer.unref();
    }

    waitQueue.push(waiter);
  });
};

const releaseSlot = () => {
  activeSlots = Math.max(0, activeSlots - 1);
  pumpWaitQueue();
};

const acquirePooledSftp = async (sftpConfig, signal) => {
  await acquireSlot(sftpConfig, signal);

  const key = getPoolKey(sftpConfig);
  const maxConnections = sftpConfig.maxConnections || 5;
  const maxPerConn = sftpConfig.maxStreamsPerConnection || DEFAULT_STREAMS_PER_CONNECTION;

  let entry = findReusableEntry(key, maxPerConn);
  if (entry) {
    entry.inFlight += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    try {
      await entry.readyPromise;
      return entry;
    } catch (err) {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      scheduleIdleClose(entry);
      releaseSlot();
      throw err;
    }
  }

  // If pool is at max connections, evict one completely idle connection (if any).
  const liveCount = poolEntries.filter((e) => !e.closed).length;
  if (liveCount >= maxConnections) {
    const idleEntry = poolEntries.find((e) => !e.closed && e.inFlight === 0);
    if (idleEntry) {
      destroyPoolEntry(idleEntry);
    }
  }

  try {
    const readyPromise = createPoolEntry(sftpConfig);
    entry = poolEntries[poolEntries.length - 1];
    if (entry) {
      entry.inFlight += 1;
    }
    await readyPromise;
    return entry;
  } catch (err) {
    if (entry) {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      destroyPoolEntry(entry);
    }
    releaseSlot();
    throw err;
  }
};

const releasePooledSftp = (entry, { tainted = false } = {}) => {
  if (entry) {
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (tainted || entry.closed) {
      destroyPoolEntry(entry);
    } else if (entry.inFlight === 0) {
      scheduleIdleClose(entry);
    }
  }
  releaseSlot();
};

const normalizeEtagValue = (tag) => String(tag || '').trim().replace(/^W\//i, '');

const etagMatches = (ifNoneMatchHeader, currentEtag) => {
  if (!ifNoneMatchHeader || typeof ifNoneMatchHeader !== 'string') return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const target = normalizeEtagValue(currentEtag);
  return trimmed
    .split(',')
    .map((part) => normalizeEtagValue(part))
    .some((candidate) => candidate && candidate === target);
};

const isNotModifiedSince = (ifModifiedSinceHeader, mtimeMs) => {
  if (!ifModifiedSinceHeader || typeof ifModifiedSinceHeader !== 'string') return false;
  const parsed = Date.parse(ifModifiedSinceHeader);
  if (Number.isNaN(parsed)) return false;
  // HTTP dates have 1-second resolution.
  const fileWholeSecMs = Math.floor(mtimeMs / 1000) * 1000;
  return fileWholeSecMs <= parsed;
};

const ifRangeMatches = (ifRangeHeader, currentEtag, mtimeMs) => {
  if (!ifRangeHeader || typeof ifRangeHeader !== 'string') return true;
  const trimmed = ifRangeHeader.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || /^W\//i.test(trimmed)) {
    return normalizeEtagValue(trimmed) === normalizeEtagValue(currentEtag);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(mtimeMs / 1000) * 1000 === parsed;
};

/**
 * Shared SFTP file streaming helper used by both Alert Media and Media Gallery.
 */
export const streamSftpFile = ({
  req,
  res,
  logTag = 'AlertMedia',
  idLabel = 'alertId',
  resourceId,
  remotePath,
  contentDisposition = 'inline',
  cacheControl = 'private, max-age=60',
  enableConditionalCache = false,
  beforeStream = null,
  sftpConfig = env.sftp,
}) =>
  new Promise((resolve) => {
    if (!sftpConfig?.enabled) {
      sendJsonError(res, 503, 'Media service is not configured.');
      resolve();
      return;
    }

    const abortController = new AbortController();
    let finished = false;
    let entry = null;
    let readStream = null;
    let released = false;

    const releaseOnce = (tainted = false) => {
      if (released) return;
      released = true;
      if (entry) {
        releasePooledSftp(entry, { tainted });
        entry = null;
      }
    };

    const cleanupStream = () => {
      if (readStream) {
        readStream.removeAllListeners('error');
        // Swallow late errors emitted by ssh2 when destroying an in-flight stream on abort/disconnect.
        readStream.on('error', () => {});
        if (!readStream.destroyed) {
          readStream.destroy();
        }
        readStream = null;
      }
    };

    const done = (tainted = false) => {
      if (finished) return;
      finished = true;
      abortController.abort();
      req.removeListener('aborted', onClientAbort);
      res.removeListener('close', onResponseClose);
      cleanupStream();
      releaseOnce(tainted);
      resolve();
    };

    const fail = (status, code, message, tainted = false) => {
      if (finished) return;
      logSftpFailure(logTag, idLabel, resourceId, code);
      sendJsonError(res, status, message);
      done(tainted);
    };

    const onClientAbort = () => done(false);
    const onResponseClose = () => {
      if (!res.writableEnded) done(false);
    };

    req.once('aborted', onClientAbort);
    res.once('close', onResponseClose);

    acquirePooledSftp(sftpConfig, abortController.signal)
      .then((acquiredEntry) => {
        if (finished) {
          releasePooledSftp(acquiredEntry);
          return;
        }
        entry = acquiredEntry;
        const sftp = entry.sftp;
        if (!sftp) {
          fail(502, 'SFTP_INIT_ERROR', 'Unable to retrieve media from server.', true);
          return;
        }

        sftp.stat(remotePath, (statErr, stats) => {
          if (finished) return;
          if (statErr) {
            if (isSftpNotFound(statErr)) {
              fail(404, 'MEDIA_NOT_FOUND', 'Media file not found.');
            } else {
              fail(502, 'SFTP_STAT_ERROR', 'Unable to retrieve media from server.');
            }
            return;
          }

          if (!stats || typeof stats.size !== 'number' || !stats.isFile()) {
            fail(404, 'MEDIA_NOT_FOUND', 'Media file not found.');
            return;
          }

          if (typeof beforeStream === 'function') {
            const check = beforeStream(stats);
            if (check && check.allowed === false) {
              fail(
                check.status || 404,
                check.code || 'MEDIA_NOT_FOUND',
                check.message || 'Media file not found.'
              );
              return;
            }
          }

          const fileSize = stats.size;
          const mtimeSec = typeof stats.mtime === 'number' && Number.isFinite(stats.mtime)
            ? Math.floor(stats.mtime)
            : 0;
          const mtimeMs = mtimeSec * 1000;
          const contentType = getContentType(remotePath);

          let etag = null;
          if (enableConditionalCache) {
            etag = `W/"${fileSize.toString(16)}-${mtimeSec.toString(16)}"`;
            const lastModified = new Date(mtimeMs).toUTCString();
            res.setHeader('ETag', etag);
            res.setHeader('Last-Modified', lastModified);

            const ifNoneMatch = req.headers?.['if-none-match'];
            const ifModifiedSince = req.headers?.['if-modified-since'];
            const notModified = ifNoneMatch
              ? etagMatches(ifNoneMatch, etag)
              : isNotModifiedSince(ifModifiedSince, mtimeMs);

            if (notModified) {
              res.setHeader('Cache-Control', cacheControl);
              res.status(304).end();
              done(false);
              return;
            }
          }

          const rangeHeader = req.headers?.range;
          const useRange =
            rangeHeader &&
            (!enableConditionalCache ||
              ifRangeMatches(req.headers?.['if-range'], etag, mtimeMs));
          const parsedRange = useRange ? parseRangeHeader(rangeHeader, fileSize) : null;

          if (parsedRange && parsedRange.invalid) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            res.setHeader('Accept-Ranges', 'bytes');
            sendJsonError(res, 416, 'Requested range not satisfiable.');
            done(false);
            return;
          }

          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Disposition', contentDisposition);
          res.setHeader('Cache-Control', cacheControl);

          const streamOpts = {};
          if (parsedRange) {
            const { start, end } = parsedRange;
            streamOpts.start = start;
            streamOpts.end = end;
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
            res.setHeader('Content-Length', String(end - start + 1));
          } else {
            res.status(200);
            res.setHeader('Content-Length', String(fileSize));
          }

          try {
            readStream = sftp.createReadStream(remotePath, streamOpts);
          } catch {
            fail(502, 'SFTP_STREAM_ERROR', 'Unable to retrieve media from server.');
            return;
          }

          readStream.on('error', (streamErr) => {
            if (isSftpNotFound(streamErr)) {
              fail(404, 'MEDIA_NOT_FOUND', 'Media file not found.');
            } else {
              fail(502, 'SFTP_STREAM_ERROR', 'Unable to retrieve media from server.');
            }
          });

          res.once('finish', () => done(false));
          readStream.pipe(res);
        });
      })
      .catch((err) => {
        if (finished || err?.code === 'ABORTED') {
          done(false);
          return;
        }
        if (err?.code === 'SFTP_BUSY') {
          fail(503, 'SFTP_BUSY', 'Media service is busy. Please try again shortly.');
          return;
        }
        if (err?.code === 'SFTP_HOST_KEY_INVALID') {
          fail(502, 'SFTP_HOST_KEY_INVALID', 'Unable to connect to media server.');
          return;
        }
        fail(502, classifySftpError(err), 'Unable to retrieve media from server.');
      });
  });

/**
 * Stream an alert image or video directly from the SFTP server to the Express response.
 * Keeps existing signature and behavior unchanged for callers.
 */
export const streamAlertMedia = ({
  req,
  res,
  alertId,
  remotePath,
  contentDisposition = 'inline',
  sftpConfig = env.sftp,
}) =>
  streamSftpFile({
    req,
    res,
    logTag: 'AlertMedia',
    idLabel: 'alertId',
    resourceId: alertId,
    remotePath,
    contentDisposition,
    cacheControl: 'private, max-age=60',
    sftpConfig,
  });

const isRegularDirectoryEntry = (entry) => {
  if (entry?.attrs && typeof entry.attrs.mode === 'number') {
    const typeBits = entry.attrs.mode & 0o170000;
    if (typeBits !== 0) {
      return typeBits === 0o100000;
    }
  }
  if (typeof entry?.longname === 'string' && entry.longname.length > 0) {
    return entry.longname.startsWith('-');
  }
  return false;
};

/**
 * List media file metadata for `<basePath>/<serialNo>/<kindDir>`.
 * Caches raw file metadata only (TTL 30s, max 100 entries) keyed by `serialNo:kind`.
 * Role, scope, and assignment cutoff filters MUST be applied by the caller after reading.
 */
export const listDeviceMediaFiles = async ({
  serialNo,
  kind,
  deviceId,
  sftpConfig = env.sftp,
}) => {
  const folderPath = resolveGalleryFolderPath({
    basePath: sftpConfig?.basePath,
    serialNo,
    kind,
    imageDir: sftpConfig?.imageDir,
    videoDir: sftpConfig?.videoDir,
  });

  if (!folderPath) {
    throw Object.assign(new Error('Invalid media folder'), { code: 'INVALID_FOLDER' });
  }

  const cacheKey = `${serialNo}:${kind}`;
  const now = Date.now();
  const cached = mediaListCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return {
      files: cached.files,
      truncated: cached.truncated,
      cacheHit: true,
    };
  }

  const entry = await acquirePooledSftp(sftpConfig);
  let tainted = false;
  try {
    const sftp = entry.sftp;
    if (!sftp) {
      tainted = true;
      throw Object.assign(new Error('SFTP not ready'), { code: 'SFTP_INIT_ERROR' });
    }

    const rawEntries = await new Promise((resolve, reject) => {
      sftp.readdir(folderPath, (err, list) => {
        if (err) {
          if (isSftpNotFound(err)) {
            resolve([]);
            return;
          }
          reject(err);
          return;
        }
        resolve(Array.isArray(list) ? list : []);
      });
    });

    const filtered = [];
    for (const item of rawEntries) {
      const name = item?.filename;
      if (!isRegularDirectoryEntry(item)) continue;
      const check = isValidMediaFileName(name, kind);
      if (!check.valid) continue;
      const mtimeSeconds = typeof item.attrs?.mtime === 'number' ? item.attrs.mtime : 0;
      const size = typeof item.attrs?.size === 'number' && item.attrs.size >= 0 ? item.attrs.size : 0;
      const mtimeMs = mtimeSeconds * 1000;
      filtered.push({
        name,
        kind,
        size,
        modifiedAt: new Date(mtimeMs).toISOString(),
        mtimeMs,
        contentType: check.contentType,
      });
    }

    filtered.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name.localeCompare(a.name);
    });

    const truncated = filtered.length > MEDIA_LIST_MAX_FILES;
    const files = truncated ? filtered.slice(0, MEDIA_LIST_MAX_FILES) : filtered;

    if (mediaListCache.size >= MEDIA_LIST_CACHE_MAX_ENTRIES) {
      const oldestKey = mediaListCache.keys().next().value;
      if (oldestKey !== undefined) {
        mediaListCache.delete(oldestKey);
      }
    }
    mediaListCache.set(cacheKey, {
      files,
      truncated,
      expiresAt: Date.now() + MEDIA_LIST_CACHE_TTL_MS,
    });

    return { files, truncated, cacheHit: false };
  } catch (err) {
    const code = classifySftpError(err);
    logSftpFailure('MediaGallery', 'deviceId', deviceId ?? serialNo, code);
    throw err;
  } finally {
    releasePooledSftp(entry, { tainted });
  }
};
