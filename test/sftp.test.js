import assert from 'node:assert/strict';
import test from 'node:test';

// Provide minimal dummy env vars required by src/config/env.js before importing sftp.js.
process.env.PORT = process.env.PORT || '3000';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://unused';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unused';
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1d';

const { resolveAlertMediaPath } = await import('../src/utils/sftp.js');

const baseOpts = {
  basePath: '/ftp/RTGAIESC',
  serialNo: 'RTGAIESC001',
  imageDir: 'Images',
  videoDir: 'Videos',
};

test('resolveAlertMediaPath strips leading serialNo case-insensitively without doubling folder', () => {
  assert.equal(
    resolveAlertMediaPath({
      ...baseOpts,
      mediaDir: 'Images',
      storedPath: 'rtgaiesc001/Images/RTGAIESC001_20261221_101500.jpg',
    }),
    '/ftp/RTGAIESC/RTGAIESC001/Images/RTGAIESC001_20261221_101500.jpg'
  );

  assert.equal(
    resolveAlertMediaPath({
      ...baseOpts,
      mediaDir: 'Videos',
      storedPath: 'RtGaIeSc001/Videos/Clip_Name.mp4',
    }),
    '/ftp/RTGAIESC/RTGAIESC001/Videos/Clip_Name.mp4'
  );

  assert.equal(
    resolveAlertMediaPath({
      ...baseOpts,
      mediaDir: 'Images',
      storedPath: 'RTGAIESC001/Images/RTGAIESC001_20261221_101500.jpg',
    }),
    '/ftp/RTGAIESC/RTGAIESC001/Images/RTGAIESC001_20261221_101500.jpg'
  );
});

test('resolveAlertMediaPath resolves relative paths and filename-only paths strictly under DB serialNo', () => {
  assert.equal(
    resolveAlertMediaPath({
      ...baseOpts,
      mediaDir: 'Images',
      storedPath: 'Images/RTGAIESC001_20261221_101500.jpg',
    }),
    '/ftp/RTGAIESC/RTGAIESC001/Images/RTGAIESC001_20261221_101500.jpg'
  );

  assert.equal(
    resolveAlertMediaPath({
      ...baseOpts,
      mediaDir: 'Videos',
      storedPath: 'RTGAIESC001_20261221_101500.mp4',
    }),
    '/ftp/RTGAIESC/RTGAIESC001/Videos/RTGAIESC001_20261221_101500.mp4'
  );
});

test('resolveAlertMediaPath rejects absolute paths, traversal, backslashes, and empty values', () => {
  for (const bad of [
    '/ftp/RTGAIESC/RTGAIESC001/Images/x.jpg',
    '/etc/passwd',
    '../RTGAIESC002/Images/x.jpg',
    'Images/../secret.jpg',
    'Images\\x.jpg',
    'RTGAIESC001/',
    'rtgaiesc001/',
    '',
  ]) {
    assert.equal(
      resolveAlertMediaPath({
        ...baseOpts,
        mediaDir: 'Images',
        storedPath: bad,
      }),
      null,
      `Expected null for ${JSON.stringify(bad)}`
    );
  }
});
