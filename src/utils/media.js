import path from 'node:path';

export const CONTENT_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
};

export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.mkv']);
const SAFE_MEDIA_NAME_REGEX = /^[A-Za-z0-9._ \-()]+$/;
const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;

const hasControlChar = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const hasUnsafeSegmentOrChars = (value) => {
  if (typeof value !== 'string') return true;
  if (value.length === 0 || value.includes('\0') || value.includes('\\')) return true;
  if (WINDOWS_DRIVE_REGEX.test(value)) return true;
  return value.split('/').some((seg) => seg === '..');
};

/**
 * Validate a single media filename segment.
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

export const getMediaContentType = (name) => {
  const ext = path.posix.extname(String(name || '')).toLowerCase();
  return CONTENT_TYPES[ext] || 'application/octet-stream';
};

/**
 * Extract a validated filename from a stored Alert.imagePath or Alert.videoPath.
 * Accepts:
 *   - "RTGAIESC001_20261228_102436_S04.jpg"
 *   - "Images/RTGAIESC001_20261228_102436_S04.jpg"
 *   - "RTGAIESC001/Images/RTGAIESC001_20261228_102436_S04.jpg" (serialNo stripped case-insensitively)
 *   - "./Images/..."
 * Rejects absolute paths, traversal segments, backslashes, nested unexpected folders, and bad extensions.
 */
export const extractMediaFileName = (storedPath, serialNo, expectedKind) => {
  if (typeof storedPath !== 'string') return null;
  const trimmedStored = storedPath.trim();

  if (!trimmedStored || trimmedStored.startsWith('/') || hasUnsafeSegmentOrChars(trimmedStored)) {
    return null;
  }

  let relative = path.posix.normalize(trimmedStored).replace(/^(\.\/)+/, '');
  if (!relative || relative === '.' || relative.startsWith('/') || relative.includes('..')) {
    return null;
  }

  // Strip one leading "<serialNo>/" segment case-insensitively if present.
  if (typeof serialNo === 'string' && serialNo.trim()) {
    const trimmedSerial = serialNo.trim();
    if (
      !trimmedSerial.includes('/') &&
      !hasUnsafeSegmentOrChars(trimmedSerial) &&
      relative.toLowerCase().startsWith(`${trimmedSerial.toLowerCase()}/`)
    ) {
      relative = relative.slice(trimmedSerial.length + 1);
      if (!relative || relative === '.' || relative.startsWith('/')) {
        return null;
      }
    }
  }

  // Strip one leading "Images/" or "Videos/" folder matching expectedKind (case-insensitive).
  if (relative.includes('/')) {
    const slashIdx = relative.indexOf('/');
    const folder = relative.slice(0, slashIdx).toLowerCase();
    const rest = relative.slice(slashIdx + 1);

    const expectedFolder =
      expectedKind === 'image' ? 'images' : expectedKind === 'video' ? 'videos' : null;
    const isAllowedFolder = expectedFolder
      ? folder === expectedFolder
      : folder === 'images' || folder === 'videos';

    if (!isAllowedFolder || !rest || rest.includes('/')) {
      return null;
    }
    relative = rest;
  }

  const check = isValidMediaFileName(relative, expectedKind);
  return check.valid ? relative : null;
};
