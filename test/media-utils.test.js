import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractMediaFileName,
  getMediaContentType,
  isValidMediaFileName,
} from '../src/utils/media.js';

test('extractMediaFileName strips leading serialNo and kind folder case-insensitively', () => {
  assert.equal(
    extractMediaFileName(
      'rtgaiesc001/Images/RTGAIESC001_20261228_102436_S04.jpg',
      'RTGAIESC001',
      'image'
    ),
    'RTGAIESC001_20261228_102436_S04.jpg'
  );

  assert.equal(
    extractMediaFileName('RtGaIeSc001/Videos/Clip_Name.mp4', 'RTGAIESC001', 'video'),
    'Clip_Name.mp4'
  );

  assert.equal(
    extractMediaFileName('Images/RTGAIESC001_20261228_102436_S04.jpg', 'RTGAIESC001', 'image'),
    'RTGAIESC001_20261228_102436_S04.jpg'
  );

  assert.equal(
    extractMediaFileName('./Videos/RTGAIESC001_20261228_102436_S04.webm', 'RTGAIESC001', 'video'),
    'RTGAIESC001_20261228_102436_S04.webm'
  );
});

test('extractMediaFileName accepts filename-only values matching expectedKind', () => {
  assert.equal(
    extractMediaFileName('RTGAIESC001_20261228_102436_S04.jpg', 'RTGAIESC001', 'image'),
    'RTGAIESC001_20261228_102436_S04.jpg'
  );
  assert.equal(
    extractMediaFileName('RTGAIESC001_20261228_102436_S04.mp4', 'RTGAIESC001', 'video'),
    'RTGAIESC001_20261228_102436_S04.mp4'
  );
});

test('extractMediaFileName rejects unsafe paths, mismatched folders, and unsupported extensions', () => {
  for (const bad of [
    '/ftp/RTGAIESC/RTGAIESC001/Images/x.jpg',
    '/etc/passwd',
    '../RTGAIESC002/Images/x.jpg',
    'Images/../secret.jpg',
    'Images\\x.jpg',
    'Videos/x.jpg',
    'Images/nested/x.jpg',
    'RTGAIESC001/',
    'rtgaiesc001/',
    '.hidden.jpg',
    'script.exe',
    'clip.mp4',
    '',
  ]) {
    assert.equal(
      extractMediaFileName(bad, 'RTGAIESC001', 'image'),
      null,
      `Expected null for ${JSON.stringify(bad)}`
    );
  }
});

test('isValidMediaFileName and getMediaContentType validate extensions and MIME types', () => {
  assert.deepEqual(isValidMediaFileName('sample.jpg', 'image'), {
    valid: true,
    kind: 'image',
    contentType: 'image/jpeg',
  });
  assert.deepEqual(isValidMediaFileName('sample.mp4', 'video'), {
    valid: true,
    kind: 'video',
    contentType: 'video/mp4',
  });
  assert.equal(isValidMediaFileName('sample.mp4', 'image').valid, false);
  assert.equal(getMediaContentType('clip.webm'), 'video/webm');
  assert.equal(getMediaContentType('unknown.bin'), 'application/octet-stream');
});
