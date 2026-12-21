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

const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;

let activeConnections = 0;

export const getActiveSftpConnections = () => activeConnections;

const hasUnsafeSegmentOrChars = (value) => {
  if (typeof value !== 'string') return true;
  if (value.length === 0 || value.includes('\0') || value.includes('\\')) return true;
  if (WINDOWS_DRIVE_REGEX.test(value)) return true;
  const segments = value.split('/');
  return segments.some((seg) => seg === '..');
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
  // Multiple byte ranges are not supported.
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
  if (err?.level === 'client-authentication') return 'SFTP_AUTH_FAILED';
  if (err?.level === 'client-timeout' || err?.code === 'ETIMEDOUT') return 'SFTP_TIMEOUT';
  if (/handshake|host/i.test(String(err?.message || ''))) return 'SFTP_HANDSHAKE_FAILED';
  return 'SFTP_CONNECT_ERROR';
};

const logMediaFailure = (alertId, code) => {
  console.error(`[AlertMedia] alertId=${alertId} error=${code}`);
};

const sendJsonError = (res, status, message) => {
  if (!res.headersSent) {
    res.status(status).json({ success: false, message });
  } else if (!res.writableEnded) {
    res.end();
  }
};

/**
 * Stream an alert image or video directly from the SFTP server to the Express response.
 */
export const streamAlertMedia = ({ req, res, alertId, remotePath, sftpConfig = env.sftp }) =>
  new Promise((resolve) => {
    if (!sftpConfig?.enabled) {
      sendJsonError(res, 503, 'Media service is not configured.');
      resolve();
      return;
    }

    const maxConnections = sftpConfig.maxConnections || 5;
    if (activeConnections >= maxConnections) {
      logMediaFailure(alertId, 'SFTP_BUSY');
      sendJsonError(res, 503, 'Media service is busy. Please try again shortly.');
      resolve();
      return;
    }

    let expectedFingerprint = null;
    if (sftpConfig.hostKeySha256) {
      expectedFingerprint = parseHostKeyFingerprint(sftpConfig.hostKeySha256);
      if (!expectedFingerprint) {
        logMediaFailure(alertId, 'SFTP_HOST_KEY_INVALID');
        sendJsonError(res, 502, 'Unable to connect to media server.');
        resolve();
        return;
      }
    }

    activeConnections += 1;
    let released = false;
    let finished = false;
    let readStream = null;
    let timeoutTimer = null;
    const client = new Client();

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (readStream) {
        readStream.removeAllListeners('error');
        if (!readStream.destroyed) {
          readStream.destroy();
        }
        readStream = null;
      }
      try {
        client.end();
      } catch {
        // Ignore close errors.
      }
      if (!released) {
        released = true;
        activeConnections = Math.max(0, activeConnections - 1);
      }
    };

    const done = () => {
      if (finished) return;
      finished = true;
      req.removeListener('aborted', onClientAbort);
      res.removeListener('close', onResponseClose);
      cleanup();
      resolve();
    };

    const fail = (status, code, message) => {
      if (finished) return;
      logMediaFailure(alertId, code);
      sendJsonError(res, status, message);
      done();
    };

    const onClientAbort = () => {
      done();
    };

    const onResponseClose = () => {
      if (!res.writableEnded) {
        done();
      }
    };

    req.once('aborted', onClientAbort);
    res.once('close', onResponseClose);

    const timeoutMs = sftpConfig.timeoutMs || 10000;
    timeoutTimer = setTimeout(() => {
      fail(502, 'SFTP_TIMEOUT', 'Media server timed out.');
    }, timeoutMs);
    if (typeof timeoutTimer.unref === 'function') {
      timeoutTimer.unref();
    }

    client.on('error', (err) => {
      fail(502, classifySftpError(err), 'Unable to retrieve media from server.');
    });

    client.on('end', () => {
      if (!finished) {
        if (!res.headersSent) {
          fail(502, 'SFTP_DISCONNECTED', 'Unable to retrieve media from server.');
        } else {
          done();
        }
      }
    });

    client.on('ready', () => {
      if (finished) return;

      client.sftp((sftpErr, sftp) => {
        if (finished) return;
        if (sftpErr) {
          fail(502, 'SFTP_INIT_ERROR', 'Unable to retrieve media from server.');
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

          // Clear connection timeout once streaming is ready; stream errors/close handle lifecycle.
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }

          const fileSize = stats.size;
          const contentType = getContentType(remotePath);
          const rangeHeader = req.headers?.range;
          const parsedRange = parseRangeHeader(rangeHeader, fileSize);

          if (parsedRange && parsedRange.invalid) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            res.setHeader('Accept-Ranges', 'bytes');
            sendJsonError(res, 416, 'Requested range not satisfiable.');
            done();
            return;
          }

          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Disposition', 'inline');
          res.setHeader('Cache-Control', 'private, max-age=60');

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

          res.once('finish', done);
          readStream.pipe(res);
        });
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
    } catch {
      fail(502, 'SFTP_CONNECT_ERROR', 'Unable to retrieve media from server.');
    }
  });
