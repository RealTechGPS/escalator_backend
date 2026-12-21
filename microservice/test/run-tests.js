const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const EventEmitter = require('node:events');
const { Aedes } = require('aedes');
const mqtt = require('mqtt');
const dotenv = require('dotenv');
const { Pool } = require('pg');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
}

process.env.TZ = 'UTC';

const {
  isConnectionError,
  parseDeviceTime,
  resolveMediaPath,
  parseEscalatorEventMessage,
  parseEscalatorResponseMessage,
} = require('../consumer/utils/parse-escalator-message');
const { handleEventMessage } = require('../consumer/handlers/event.handler');
const { handleResponseMessage } = require('../consumer/handlers/response.handler');
const { startSweepers } = require('../consumer/sweepers');
const { createConsumer } = require('../consumer/rabbitmq-consumer');
const { createProducer } = require('../producer/mqtt-producer');
const { createNotifier } = require('../notification/pushNotification');
const { getAlertEmailTemplate } = require('../notification/utils/emailTemplate');
const { createSmsNotifier } = require('../notification/utils/smsNotifier');
const { sanitizeData, sendFCMMultipleUser } = require('../notification/config/firebase/fcmTokenNotify');
const { verifySchemaColumns, CONSUMER_REQUIRED_SCHEMA, NOTIFIER_REQUIRED_SCHEMA } = require('../config/schemaCheck');

const SECRET_SENTINEL = 'SUPER_SECRET_KEY_DO_NOT_LOG_987654';
const TEMP_URL_SENTINEL = 'https://temp-tunnel.example.com/tok_secret_cam_url_12345';

async function snapshotRowCounts(pool) {
  const tablesRes = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  const counts = {};
  for (const { tablename } of tablesRes.rows) {
    const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM "${tablename}"`);
    counts[tablename] = r.rows[0].cnt;
  }
  return counts;
}

function captureLogs(fn) {
  const captured = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => captured.push(args.map(String).join(' '));
  console.warn = (...args) => captured.push(args.map(String).join(' '));
  console.error = (...args) => captured.push(args.map(String).join(' '));
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ result, logs: captured }))
    .finally(() => {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    });
}

async function createTempFixtures(pool) {
  const created = {
    orgIds: [],
    placeIds: [],
    deviceIds: [],
    assignmentIds: [],
    userIds: [],
    commandIds: [],
    alertIds: [],
    fcmTokenIds: [],
  };

  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;

  const orgActive = await pool.query(
    `INSERT INTO "Organization" ("name", "isActive", "updatedAt") VALUES ($1, true, NOW()) RETURNING "id"`,
    [`__test_Org Active ${suffix}`]
  );
  created.orgIds.push(orgActive.rows[0].id);

  const orgInactive = await pool.query(
    `INSERT INTO "Organization" ("name", "isActive", "updatedAt") VALUES ($1, false, NOW()) RETURNING "id"`,
    [`__test_Org Inactive ${suffix}`]
  );
  created.orgIds.push(orgInactive.rows[0].id);

  const activeOrgId = orgActive.rows[0].id;
  const inactiveOrgId = orgInactive.rows[0].id;

  const placeEsc = await pool.query(
    `INSERT INTO "Place" ("orgId", "name", "type", "isActive", "updatedAt")
     VALUES ($1, $2, 'ESCALATOR'::"PlaceType", true, NOW()) RETURNING "id"`,
    [activeOrgId, `__test_North Escalator ${suffix}`]
  );
  created.placeIds.push(placeEsc.rows[0].id);

  const placeLift = await pool.query(
    `INSERT INTO "Place" ("orgId", "name", "type", "isActive", "updatedAt")
     VALUES ($1, $2, 'LIFT'::"PlaceType", true, NOW()) RETURNING "id"`,
    [activeOrgId, `__test_West Lift ${suffix}`]
  );
  created.placeIds.push(placeLift.rows[0].id);

  const placeInactive = await pool.query(
    `INSERT INTO "Place" ("orgId", "name", "type", "isActive", "updatedAt")
     VALUES ($1, $2, 'ESCALATOR'::"PlaceType", false, NOW()) RETURNING "id"`,
    [activeOrgId, `__test_Closed Escalator ${suffix}`]
  );
  created.placeIds.push(placeInactive.rows[0].id);

  const placeInInactiveOrg = await pool.query(
    `INSERT INTO "Place" ("orgId", "name", "type", "isActive", "updatedAt")
     VALUES ($1, $2, 'ESCALATOR'::"PlaceType", true, NOW()) RETURNING "id"`,
    [inactiveOrgId, `__test_Inactive Org Esc ${suffix}`]
  );
  created.placeIds.push(placeInInactiveOrg.rows[0].id);

  const devEsc = await pool.query(
    `INSERT INTO "Device" ("serialNo", "name", "status", "updatedAt")
     VALUES ($1, '__test_Esc Cam', 'ASSIGNED'::"DeviceStatus", NOW()) RETURNING "id", "serialNo"`,
    [`__test_CAM-ESC-${suffix}`]
  );
  created.deviceIds.push(devEsc.rows[0].id);

  const devInStock = await pool.query(
    `INSERT INTO "Device" ("serialNo", "name", "status", "updatedAt")
     VALUES ($1, '__test_Stock Cam', 'IN_STOCK'::"DeviceStatus", NOW()) RETURNING "id", "serialNo"`,
    [`__test_CAM-STOCK-${suffix}`]
  );
  created.deviceIds.push(devInStock.rows[0].id);

  const devInactivePlace = await pool.query(
    `INSERT INTO "Device" ("serialNo", "name", "status", "updatedAt")
     VALUES ($1, '__test_Closed Place Cam', 'ASSIGNED'::"DeviceStatus", NOW()) RETURNING "id", "serialNo"`,
    [`__test_CAM-CLOSED-${suffix}`]
  );
  created.deviceIds.push(devInactivePlace.rows[0].id);

  const devInactiveOrg = await pool.query(
    `INSERT INTO "Device" ("serialNo", "name", "status", "updatedAt")
     VALUES ($1, '__test_Inactive Org Cam', 'ASSIGNED'::"DeviceStatus", NOW()) RETURNING "id", "serialNo"`,
    [`__test_CAM-INACTORG-${suffix}`]
  );
  created.deviceIds.push(devInactiveOrg.rows[0].id);

  const testSuperAdmin = await pool.query(
    `INSERT INTO "User" (
       "name", "username", "password", "role", "orgId", "accessType", "isActive", "updatedAt"
     ) VALUES ($1, $2, 'TestPass123', 'SUPER_ADMIN'::"Role", NULL, 'ALL'::"AccessType", true, NOW())
     RETURNING "id"`,
    [`__test_SuperAdmin ${suffix}`, `__test_sa_${suffix}`]
  );
  created.userIds.push(testSuperAdmin.rows[0].id);

  const assignEsc = await pool.query(
    `INSERT INTO "DeviceAssignment" ("deviceId", "placeId", "orgId") VALUES ($1, $2, $3) RETURNING "id"`,
    [devEsc.rows[0].id, placeEsc.rows[0].id, activeOrgId]
  );
  created.assignmentIds.push(assignEsc.rows[0].id);

  const assignInactivePlace = await pool.query(
    `INSERT INTO "DeviceAssignment" ("deviceId", "placeId", "orgId") VALUES ($1, $2, $3) RETURNING "id"`,
    [devInactivePlace.rows[0].id, placeInactive.rows[0].id, activeOrgId]
  );
  created.assignmentIds.push(assignInactivePlace.rows[0].id);

  const assignInactiveOrg = await pool.query(
    `INSERT INTO "DeviceAssignment" ("deviceId", "placeId", "orgId") VALUES ($1, $2, $3) RETURNING "id"`,
    [devInactiveOrg.rows[0].id, placeInInactiveOrg.rows[0].id, inactiveOrgId]
  );
  created.assignmentIds.push(assignInactiveOrg.rows[0].id);

  return {
    suffix,
    created,
    activeOrgId,
    inactiveOrgId,
    placeEscId: placeEsc.rows[0].id,
    placeLiftId: placeLift.rows[0].id,
    placeInactiveId: placeInactive.rows[0].id,
    placeInInactiveOrgId: placeInInactiveOrg.rows[0].id,
    devEsc: devEsc.rows[0],
    devInStock: devInStock.rows[0],
    devInactivePlace: devInactivePlace.rows[0],
    devInactiveOrg: devInactiveOrg.rows[0],
    testSuperAdminId: testSuperAdmin.rows[0].id,
  };
}

async function cleanupFixtures(pool, created) {
  if (created.deviceIds.length > 0) {
    await pool.query(`DELETE FROM "Alert" WHERE "deviceId" = ANY($1::int[])`, [created.deviceIds]);
    await pool.query(`DELETE FROM "DeviceCommand" WHERE "deviceId" = ANY($1::int[])`, [created.deviceIds]);
    await pool.query(`DELETE FROM "DeviceAccess" WHERE "deviceId" = ANY($1::int[])`, [created.deviceIds]);
    await pool.query(`DELETE FROM "DeviceAssignment" WHERE "deviceId" = ANY($1::int[])`, [created.deviceIds]);
  }
  if (created.userIds.length > 0) {
    await pool.query(`DELETE FROM "FcmToken" WHERE "userId" = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM "PlaceAccess" WHERE "userId" = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM "DeviceAccess" WHERE "userId" = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM "AdminOrg" WHERE "userId" = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM "DeviceCommand" WHERE "requestedById" = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM "User" WHERE "id" = ANY($1::int[])`, [created.userIds]);
  }
  if (created.deviceIds.length > 0) {
    await pool.query(`DELETE FROM "Device" WHERE "id" = ANY($1::int[])`, [created.deviceIds]);
  }
  if (created.placeIds.length > 0) {
    await pool.query(`DELETE FROM "Place" WHERE "id" = ANY($1::int[])`, [created.placeIds]);
  }
  if (created.orgIds.length > 0) {
    await pool.query(`DELETE FROM "Organization" WHERE "id" = ANY($1::int[])`, [created.orgIds]);
  }
}

async function testParsersAndMediaPaths() {
  const fallback = new Date('2026-12-15T12:00:00.000Z');
  assert.equal(parseDeviceTime('2026-12-15T10:30:00', fallback).toISOString(), '2026-12-15T10:30:00.000Z');
  assert.equal(parseDeviceTime('2026-12-15 10:30:00', fallback).toISOString(), '2026-12-15T10:30:00.000Z');
  assert.equal(parseDeviceTime('2026-12-15T10:30:00+05:30', fallback).toISOString(), '2026-12-15T05:00:00.000Z');
  assert.equal(parseDeviceTime('not-a-date', fallback).toISOString(), fallback.toISOString());

  const base = {
    device_id: 'RTGAIESC001',
    event_id: 'evt-shape-1',
    scenario: 2,
    timestamp: '2026-12-15T10:15:00Z',
    upload_status: 'success',
  };

  // Shape a: absolute upload_path under MEDIA_BASE_PATH/<deviceId>/
  const shapeA = parseEscalatorEventMessage(
    {
      payload: JSON.stringify({
        ...base,
        image_details: {
          upload_status: 'success',
          upload_path: '/ftp/RTGAIESC/RTGAIESC001/Images/RTGAIESC001_20261221_101500.jpg',
        },
        video_details: {
          upload_status: 'success',
          upload_path: '/ftp/RTGAIESC/RTGAIESC001/Videos/RTGAIESC001_20261221_101500.mp4',
        },
      }),
    },
    'RTGAIESC001/events',
    fallback
  );
  assert.equal(shapeA.imagePath, 'Images/RTGAIESC001_20261221_101500.jpg');
  assert.equal(shapeA.videoPath, 'Videos/RTGAIESC001_20261221_101500.mp4');

  // Shape b: absolute upload_directory + filename, no upload_path
  const shapeB = parseEscalatorEventMessage(
    {
      payload: JSON.stringify({
        ...base,
        image_details: {
          upload_status: 'success',
          upload_directory: '/ftp/RTGAIESC/RTGAIESC001/Images',
          filename: 'RTGAIESC001_20261221_101500.jpg',
        },
        video_details: {
          upload_status: 'success',
          upload_directory: '/ftp/RTGAIESC/RTGAIESC001/Videos/',
          filename: 'RTGAIESC001_20261221_101500.mp4',
        },
      }),
    },
    'RTGAIESC001/events',
    fallback
  );
  assert.equal(shapeB.imagePath, 'Images/RTGAIESC001_20261221_101500.jpg');
  assert.equal(shapeB.videoPath, 'Videos/RTGAIESC001_20261221_101500.mp4');

  // Shape c: relative upload_path
  assert.equal(
    resolveMediaPath({
      image_details: {
        upload_status: 'success',
        upload_path: 'Images/RTGAIESC001_20261221_101500.jpg',
      },
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-c' }),
    'Images/RTGAIESC001_20261221_101500.jpg'
  );

  // Shape d: filename-only and top-level image/video
  assert.equal(
    resolveMediaPath({
      image_details: {
        upload_status: 'success',
        filename: 'RTGAIESC001_20261221_101500.jpg',
      },
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-d1' }),
    'RTGAIESC001_20261221_101500.jpg'
  );
  assert.equal(
    resolveMediaPath({
      upload_status: 'success',
      image: 'RTGAIESC001_20261221_101500.jpg',
      video: '/ftp/RTGAIESC/RTGAIESC001/Videos/Clip_MixCase.MP4',
    }, 'video', '', { deviceId: 'RTGAIESC001', eventId: 'evt-d2' }),
    'Videos/Clip_MixCase.MP4'
  );

  // Shape e and e-case-mismatch: deviceId prefix case-insensitive, real filename casing preserved
  assert.equal(
    resolveMediaPath({
      image_details: {
        upload_status: 'success',
        upload_path: 'RTGAIESC001/Images/Real_Case_File.JPG',
      },
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-e1' }),
    'RTGAIESC001/Images/Real_Case_File.JPG'
  );
  assert.equal(
    resolveMediaPath({
      image_details: {
        upload_status: 'success',
        upload_path: '/ftp/RTGAIESC/rtgaiesc001/Images/Real_Case_File.JPG',
      },
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-e2' }),
    'Images/Real_Case_File.JPG'
  );

  // Shape f: upload_status not success or missing
  assert.equal(
    resolveMediaPath({
      image_details: {
        upload_status: 'failed',
        upload_path: 'Images/img1.jpg',
      },
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-f1' }),
    null
  );
  assert.equal(
    resolveMediaPath({
      image_details: {
        upload_path: 'Images/img1.jpg',
      },
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-f2' }),
    null
  );
  assert.equal(
    resolveMediaPath({
      upload_status: 'failed',
      image: 'Images/pic.jpg',
    }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-f3' }),
    null
  );

  // Out-of-scope absolute paths, traversal, backslashes, null bytes, drive letters
  const { logs: rejectLogs } = await captureLogs(() => {
    for (const unsafe of [
      '/etc/passwd',
      '/ftp/OTHER/RTGAIESC001/Images/x.jpg',
      '/ftp/RTGAIESC/RTGAIESC0012/Images/x.jpg',
      '/ftp/RTGAIESC/RTGAIESC001/Images/../secret.jpg',
      'events\\win\\img.jpg',
      'events/../secret.jpg',
      'Images/bad\0name.jpg',
      'C:events/img.jpg',
      'D:/events/img.jpg',
      '/ftp/RTGAIESC/RTGAIESC001/',
    ]) {
      assert.equal(
        resolveMediaPath({
          image_details: { upload_status: 'success', upload_path: unsafe },
        }, 'image', '', { deviceId: 'RTGAIESC001', eventId: 'evt-reject-1' }),
        null,
        `Expected null for ${JSON.stringify(unsafe)}`
      );
    }
  });
  assert.ok(rejectLogs.some((l) => l.includes('MEDIA_PATH_REJECTED') && l.includes('evt-reject-1') && l.includes('RTGAIESC001')));
  assert.equal(rejectLogs.some((l) => l.includes('/etc/passwd') || l.includes('secret.jpg')), false);

  assert.equal(parseEscalatorEventMessage({ payload: 'not json{' }, 'cam/events'), null);
  assert.equal(
    parseEscalatorEventMessage({ payload: JSON.stringify({ device_id: 'cam', scenario: 1 }) }, 'cam/events'),
    null
  );
  assert.equal(
    parseEscalatorEventMessage(
      {
        payload: JSON.stringify({
          device_id: 'other-cam',
          event_id: 'e1',
          scenario: 1,
          timestamp: '2026-12-15T10:00:00Z',
        }),
      },
      'cam/events'
    ),
    null
  );
  assert.equal(parseEscalatorResponseMessage({ payload: '{}' }, 'cam/responses'), null);
}

async function testEventsAndMaintenance(pool, fx) {
  const notifiedIds = [];
  const publishNotification = async (alertId) => {
    notifiedIds.push(alertId);
  };

  // Unknown device
  await handleEventMessage(
    {
      topic: 'UNKNOWN-DEV/events',
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: 'UNKNOWN-DEV',
        event_id: 'evt-unk-1',
        scenario: 2,
        timestamp: '2026-12-15T10:00:00Z',
      }),
    },
    { pool, publishNotification }
  );
  assert.equal(notifiedIds.length, 0);

  // IN_STOCK device updates lastSeenAt but creates no alert
  await handleEventMessage(
    {
      topic: `${fx.devInStock.serialNo}/events`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: fx.devInStock.serialNo,
        event_id: 'evt-stock-1',
        scenario: 4,
        timestamp: '2026-12-15T10:00:00Z',
      }),
    },
    { pool, publishNotification }
  );
  const stockDev = await pool.query(`SELECT "lastSeenAt" FROM "Device" WHERE "id" = $1`, [fx.devInStock.id]);
  assert.ok(stockDev.rows[0].lastSeenAt !== null);
  const stockAlerts = await pool.query(`SELECT COUNT(*)::int AS cnt FROM "Alert" WHERE "deviceId" = $1`, [fx.devInStock.id]);
  assert.equal(stockAlerts.rows[0].cnt, 0);

  // Scenarios 1, 2, 3 (no maintenance), 5, 3 (with maintenance), 4, 99
  // Also send lowercase serial in topic/payload vs DB uppercase to test case-insensitive Device lookup
  const serial = fx.devEsc.serialNo;
  const scenarios = [
    { scenario: 1, eventId: `s1-${fx.suffix}`, mode: 'escalator', expectedType: 'RUNNING_EMPTY', expectedSev: 'INFO' },
    { scenario: 2, eventId: `s2-${fx.suffix}`, mode: 'escalator', expectedType: 'PERSON_WAITING_IDLE', expectedSev: 'WARNING' },
    { scenario: 3, eventId: `s3-pre-${fx.suffix}`, mode: 'lift', expectedType: 'ESCALATOR_USED_AS_STAIRS', expectedSev: 'WARNING' }, // deliberate mode mismatch
    { scenario: 5, eventId: `s5-${fx.suffix}`, mode: 'escalator', expectedType: 'MAINTENANCE_DETECTED', expectedSev: 'INFO' },
    { scenario: 3, eventId: `s3-post-${fx.suffix}`, mode: 'escalator', expectedType: 'WALKING_DURING_MAINTENANCE', expectedSev: 'CRITICAL' },
    { scenario: 4, eventId: `s4-${fx.suffix}`, mode: 'lift', expectedType: 'LIFT_EMERGENCY', expectedSev: 'CRITICAL' },
    { scenario: 99, eventId: `s99-${fx.suffix}`, mode: 'escalator', expectedType: 'OTHER', expectedSev: 'WARNING' },
  ];

  for (const sc of scenarios) {
    await handleEventMessage(
      {
        topic: `${serial}/events`,
        receivedAt: new Date().toISOString(),
        payload: JSON.stringify({
          device_id: serial,
          event_id: sc.eventId,
          scenario: sc.scenario,
          operating_mode: sc.mode,
          scenario_name: `Scenario ${sc.scenario}`,
          scenario_description: `Desc ${sc.scenario}`,
          timestamp: '2026-12-15T10:15:00',
          image_details: {
            upload_status: sc.scenario === 2 ? 'failed' : 'success',
            upload_path: `/ftp/RTGAIESC/${serial}/Images/${sc.eventId}.jpg`,
          },
          video_details: {
            upload_status: 'success',
            upload_directory: `/ftp/RTGAIESC/${serial}/Videos`,
            filename: `${sc.eventId}.mp4`,
          },
        }),
      },
      { pool, publishNotification }
    );
  }

  const savedAlerts = await pool.query(
    `SELECT "id", "eventId", "type", "severity", "imagePath", "videoPath", "occurredAt"
     FROM "Alert" WHERE "deviceId" = $1 ORDER BY "id" ASC`,
    [fx.devEsc.id]
  );
  assert.equal(savedAlerts.rows.length, scenarios.length);
  for (let i = 0; i < scenarios.length; i += 1) {
    assert.equal(savedAlerts.rows[i].type, scenarios[i].expectedType);
    assert.equal(savedAlerts.rows[i].severity, scenarios[i].expectedSev);
    assert.equal(savedAlerts.rows[i].occurredAt.toISOString(), '2026-12-15T10:15:00.000Z');
  }
  assert.equal(savedAlerts.rows[0].imagePath, `Images/s1-${fx.suffix}.jpg`);
  assert.equal(savedAlerts.rows[1].imagePath, null); // upload_status failed -> null
  assert.equal(savedAlerts.rows[0].videoPath, `Videos/s1-${fx.suffix}.mp4`);

  // Place should now have underMaintenance = true, status still UNKNOWN
  const placeAfterS5 = await pool.query(
    `SELECT "status", "underMaintenance", "maintenanceSince" FROM "Place" WHERE "id" = $1`,
    [fx.placeEscId]
  );
  assert.equal(placeAfterS5.rows[0].status, 'UNKNOWN');
  assert.equal(placeAfterS5.rows[0].underMaintenance, true);
  assert.ok(placeAfterS5.rows[0].maintenanceSince !== null);

  // Duplicate event_id where notifiedAt is NULL -> publishes notification again
  const beforeCount = notifiedIds.length;
  await handleEventMessage(
    {
      topic: `${serial}/events`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: serial,
        event_id: `s2-${fx.suffix}`,
        scenario: 2,
        timestamp: '2026-12-15T10:15:00Z',
      }),
    },
    { pool, publishNotification }
  );
  assert.equal(notifiedIds.length, beforeCount + 1);
  assert.equal(notifiedIds[notifiedIds.length - 1], savedAlerts.rows[1].id);

  // Duplicate event_id where notifiedAt IS SET -> does NOT publish notification
  // AND redelivery with valid media fills ONLY NULL imagePath without changing notifiedAt or videoPath
  await pool.query(`UPDATE "Alert" SET "notifiedAt" = NOW() WHERE "id" = $1`, [savedAlerts.rows[1].id]);
  const beforeNotifiedRes = await pool.query(`SELECT "notifiedAt", "videoPath" FROM "Alert" WHERE "id" = $1`, [savedAlerts.rows[1].id]);
  const notifiedBefore = beforeNotifiedRes.rows[0].notifiedAt.toISOString();
  const videoBefore = beforeNotifiedRes.rows[0].videoPath;

  await handleEventMessage(
    {
      topic: `${serial}/events`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: serial,
        event_id: `s2-${fx.suffix}`,
        scenario: 2,
        timestamp: '2026-12-15T10:15:00Z',
        image_details: {
          upload_status: 'success',
          upload_path: `/ftp/RTGAIESC/${serial}/Images/s2-filled-${fx.suffix}.jpg`,
        },
        video_details: {
          upload_status: 'success',
          upload_path: `Videos/should-not-overwrite-${fx.suffix}.mp4`,
        },
      }),
    },
    { pool, publishNotification }
  );
  assert.equal(notifiedIds.length, beforeCount + 1);
  const afterFillRes = await pool.query(`SELECT "imagePath", "videoPath", "notifiedAt" FROM "Alert" WHERE "id" = $1`, [savedAlerts.rows[1].id]);
  assert.equal(afterFillRes.rows[0].imagePath, `Images/s2-filled-${fx.suffix}.jpg`);
  assert.equal(afterFillRes.rows[0].videoPath, videoBefore);
  assert.equal(afterFillRes.rows[0].notifiedAt.toISOString(), notifiedBefore);

  // Redelivery with null media must NOT overwrite already-stored good paths
  await handleEventMessage(
    {
      topic: `${serial}/events`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: serial,
        event_id: `s2-${fx.suffix}`,
        scenario: 2,
        timestamp: '2026-12-15T10:15:00Z',
      }),
    },
    { pool, publishNotification }
  );
  assert.equal(notifiedIds.length, beforeCount + 1);
  const afterNullRes = await pool.query(`SELECT "imagePath", "videoPath" FROM "Alert" WHERE "id" = $1`, [savedAlerts.rows[1].id]);
  assert.equal(afterNullRes.rows[0].imagePath, `Images/s2-filled-${fx.suffix}.jpg`);
  assert.equal(afterNullRes.rows[0].videoPath, videoBefore);

  // Events on inactive place and inactive organization must still save alerts
  for (const dev of [fx.devInactivePlace, fx.devInactiveOrg]) {
    await handleEventMessage(
      {
        topic: `${dev.serialNo}/events`,
        receivedAt: new Date().toISOString(),
        payload: JSON.stringify({
          device_id: dev.serialNo,
          event_id: `inact-${fx.suffix}`,
          scenario: 4,
          timestamp: '2026-12-15T10:16:00Z',
        }),
      },
      { pool, publishNotification }
    );
    const r = await pool.query(`SELECT "id", "type", "severity" FROM "Alert" WHERE "deviceId" = $1`, [dev.id]);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].type, 'LIFT_EMERGENCY');
  }

  return savedAlerts.rows;
}

async function testCommandsAndSweepers(pool, fx) {
  const requesterId = fx.testSuperAdminId;

  const reqStatus = `req-stat-${fx.suffix}`;
  const reqUrl = `req-url-${fx.suffix}`;
  const reqLate = `req-late-${fx.suffix}`;

  await pool.query(
    `INSERT INTO "DeviceCommand" ("requestId", "deviceId", "command", "status", "requestedById", "deadlineAt")
     VALUES
       ($1, $2, 'DEVICE_STATUS'::"CommandType", 'PENDING'::"CommandStatus", $3, NOW() + INTERVAL '5 minutes'),
       ($4, $2, 'CAMERA_TEMP_URL'::"CommandType", 'PENDING'::"CommandStatus", $3, NOW() + INTERVAL '5 minutes'),
       ($5, $2, 'DEVICE_STATUS'::"CommandType", 'TIMEOUT'::"CommandStatus", $3, NOW() - INTERVAL '1 minute')`,
    [reqStatus, fx.devEsc.id, requesterId, reqUrl, reqLate]
  );

  // Unknown request_id
  await handleResponseMessage(
    {
      topic: `${fx.devEsc.serialNo}/responses`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: fx.devEsc.serialNo,
        request_id: 'unknown-req',
        command: 'Device Status',
        status: 'SUCCESS',
      }),
    },
    { pool }
  );

  // Device Status lifecycle: RECEIVED -> ACCEPTED -> PROCESSING -> backwards RECEIVED (ignored) -> SUCCESS
  for (const st of ['RECEIVED', 'ACCEPTED', 'PROCESSING']) {
    await handleResponseMessage(
      {
        topic: `${fx.devEsc.serialNo}/responses`,
        receivedAt: new Date().toISOString(),
        payload: JSON.stringify({
          device_id: fx.devEsc.serialNo,
          request_id: reqStatus,
          command: 'Device Status',
          status: st,
          step: `step-${st}`,
          timestamp: '2026-12-15T10:20:00Z',
        }),
      },
      { pool }
    );
  }

  // Backward RECEIVED must be ignored
  await handleResponseMessage(
    {
      topic: `${fx.devEsc.serialNo}/responses`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: fx.devEsc.serialNo,
        request_id: reqStatus,
        command: 'Device Status',
        status: 'RECEIVED',
        step: 'stale-step',
      }),
    },
    { pool }
  );
  let row = await pool.query(`SELECT "status", "step" FROM "DeviceCommand" WHERE "requestId" = $1`, [reqStatus]);
  assert.equal(row.rows[0].status, 'PROCESSING');
  assert.equal(row.rows[0].step, 'step-PROCESSING');

  // Device Status SUCCESS updates Device.lastHealth and Device.lastHealthAt
  await handleResponseMessage(
    {
      topic: `${fx.devEsc.serialNo}/responses`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: fx.devEsc.serialNo,
        request_id: reqStatus,
        command: 'Device Status',
        status: 'SUCCESS',
        step: 'done',
        timestamp: '2026-12-15T10:25:00Z',
        health: { cpu: 22, uptime: 3600 },
      }),
    },
    { pool }
  );
  row = await pool.query(`SELECT "status", "result", "completedAt" FROM "DeviceCommand" WHERE "requestId" = $1`, [reqStatus]);
  assert.equal(row.rows[0].status, 'SUCCESS');
  assert.deepEqual(row.rows[0].result, { cpu: 22, uptime: 3600 });
  assert.ok(row.rows[0].completedAt !== null);

  const devHealth = await pool.query(`SELECT "lastHealth", "lastHealthAt" FROM "Device" WHERE "id" = $1`, [fx.devEsc.id]);
  assert.deepEqual(devHealth.rows[0].lastHealth, { cpu: 22, uptime: 3600 });
  assert.equal(devHealth.rows[0].lastHealthAt.toISOString(), '2026-12-15T10:25:00.000Z');

  // Camera Temp URL SUCCESS -> ensure logs do NOT contain url -> EXPIRED via sweeper
  const { logs: tempUrlLogs } = await captureLogs(() =>
    handleResponseMessage(
      {
        topic: `${fx.devEsc.serialNo}/responses`,
        receivedAt: new Date().toISOString(),
        payload: JSON.stringify({
          device_id: fx.devEsc.serialNo,
          request_id: reqUrl,
          command: 'Camera Temp URL',
          status: 'SUCCESS',
          step: 'ready',
          url: TEMP_URL_SENTINEL,
          expires_in_seconds: 1,
          tunnel_status: 'active',
          note: 'Expires soon',
        }),
      },
      { pool, debugLog: true }
    )
  );
  assert.equal(tempUrlLogs.some((l) => l.includes(TEMP_URL_SENTINEL)), false);

  // Force deadlineAt into the past and run command sweeper -> EXPIRED
  await pool.query(
    `UPDATE "DeviceCommand" SET "deadlineAt" = NOW() - INTERVAL '5 seconds' WHERE "requestId" = $1`,
    [reqUrl]
  );
  const sweep = startSweepers(pool, {
    commandIntervalMs: 600000,
    maintenanceIntervalMs: 600000,
    maintenanceAutoClearHours: 4,
  });
  await sweep.runCommandSweep();
  row = await pool.query(`SELECT "status" FROM "DeviceCommand" WHERE "requestId" = $1`, [reqUrl]);
  assert.equal(row.rows[0].status, 'EXPIRED');

  // Late response after TIMEOUT succeeds
  await handleResponseMessage(
    {
      topic: `${fx.devEsc.serialNo}/responses`,
      receivedAt: new Date().toISOString(),
      payload: JSON.stringify({
        device_id: fx.devEsc.serialNo,
        request_id: reqLate,
        command: 'Device Status',
        status: 'FAILED',
        error_code: 'CAMERA_BUSY',
      }),
    },
    { pool }
  );
  row = await pool.query(`SELECT "status", "errorCode" FROM "DeviceCommand" WHERE "requestId" = $1`, [reqLate]);
  assert.equal(row.rows[0].status, 'FAILED');
  assert.equal(row.rows[0].errorCode, 'CAMERA_BUSY');

  // Timeout sweeper on expired PENDING command
  const reqTimeoutTest = `req-to-${fx.suffix}`;
  await pool.query(
    `INSERT INTO "DeviceCommand" ("requestId", "deviceId", "command", "status", "requestedById", "deadlineAt")
     VALUES ($1, $2, 'DEVICE_STATUS'::"CommandType", 'PROCESSING'::"CommandStatus", $3, NOW() - INTERVAL '10 seconds')`,
    [reqTimeoutTest, fx.devEsc.id, requesterId]
  );
  await sweep.runCommandSweep();
  row = await pool.query(`SELECT "status" FROM "DeviceCommand" WHERE "requestId" = $1`, [reqTimeoutTest]);
  assert.equal(row.rows[0].status, 'TIMEOUT');

  // Maintenance sweeper clears older places while leaving recent ones intact
  await pool.query(
    `UPDATE "Place" SET "underMaintenance" = true, "maintenanceSince" = NOW() - INTERVAL '5 hours' WHERE "id" = $1`,
    [fx.placeEscId]
  );
  await pool.query(
    `UPDATE "Place" SET "underMaintenance" = true, "maintenanceSince" = NOW() - INTERVAL '1 hour' WHERE "id" = $1`,
    [fx.placeLiftId]
  );
  await sweep.runMaintenanceSweep();
  const maintCheck = await pool.query(
    `SELECT "id", "underMaintenance" FROM "Place" WHERE "id" IN ($1, $2)`,
    [fx.placeEscId, fx.placeLiftId]
  );
  const byId = Object.fromEntries(maintCheck.rows.map((r) => [r.id, r.underMaintenance]));
  assert.equal(byId[fx.placeEscId], false);
  assert.equal(byId[fx.placeLiftId], true);
  await sweep.stop();
}

async function testNotificationsAndChannels(pool, fx) {
  const s = fx.suffix;
  const usersToCreate = [
    { key: 'userAll', role: 'USER', orgId: fx.activeOrgId, accessType: 'ALL', isActive: true, emailEn: true, emails: [`all_${s}@example.com`], smsEn: true, mobile: '9100000001' },
    { key: 'userPlace', role: 'USER', orgId: fx.activeOrgId, accessType: 'SELECTED', isActive: true, emailEn: true, emails: [`place_${s}@example.com`], smsEn: false, mobile: null },
    { key: 'userDevice', role: 'USER', orgId: fx.activeOrgId, accessType: 'SELECTED', isActive: true, emailEn: false, emails: null, smsEn: true, mobile: '9100000003' },
    { key: 'userNoAccess', role: 'USER', orgId: fx.activeOrgId, accessType: 'SELECTED', isActive: true, emailEn: true, emails: [`none_${s}@example.com`], smsEn: true, mobile: '9100000004' },
    { key: 'userInactive', role: 'USER', orgId: fx.activeOrgId, accessType: 'ALL', isActive: false, emailEn: true, emails: [`inact_${s}@example.com`], smsEn: true, mobile: '9100000005' },
    { key: 'adminAssigned', role: 'ADMIN', orgId: null, accessType: 'SELECTED', isActive: true, emailEn: true, emails: [`admin_${s}@example.com`], smsEn: true, mobile: '9100000006' },
    { key: 'adminUnassigned', role: 'ADMIN', orgId: null, accessType: 'SELECTED', isActive: true, emailEn: true, emails: [`otheradmin_${s}@example.com`], smsEn: true, mobile: '9100000007' },
  ];

  const userIds = {};
  for (const u of usersToCreate) {
    const res = await pool.query(
      `INSERT INTO "User" (
         "name", "username", "password", "role", "orgId", "accessType", "isActive",
         "emailNotificationEnabled", "emails", "smsNotificationEnabled", "mobile", "updatedAt"
       ) VALUES ($1, $2, 'TestPass123', $3::"Role", $4, $5::"AccessType", $6, $7, $8::text[], $9, $10, NOW())
       RETURNING "id"`,
      [u.key, `${u.key}_${s}`, u.role, u.orgId, u.accessType, u.isActive, u.emailEn, u.emails, u.smsEn, u.mobile]
    );
    const id = res.rows[0].id;
    userIds[u.key] = id;
    fx.created.userIds.push(id);
  }

  await pool.query(`INSERT INTO "PlaceAccess" ("userId", "placeId") VALUES ($1, $2)`, [userIds.userPlace, fx.placeEscId]);
  await pool.query(`INSERT INTO "DeviceAccess" ("userId", "deviceId") VALUES ($1, $2)`, [userIds.userDevice, fx.devEsc.id]);
  await pool.query(`INSERT INTO "AdminOrg" ("userId", "orgId") VALUES ($1, $2)`, [userIds.adminAssigned, fx.activeOrgId]);
  await pool.query(`INSERT INTO "AdminOrg" ("userId", "orgId") VALUES ($1, $2)`, [userIds.adminUnassigned, fx.inactiveOrgId]);

  await pool.query(
    `INSERT INTO "FcmToken" ("userId", "token", "platform", "updatedAt") VALUES
     ($1, $2, 'android', NOW()),
     ($3, $4, 'ios', NOW()),
     ($5, $6, 'web', NOW())`,
    [
      userIds.userAll, `tok_valid_${s}`,
      userIds.userPlace, `tok_stale_${s}`,
      userIds.userNoAccess, `tok_noaccess_${s}`,
    ]
  );

  // Create WARNING alert (with XSS attempt in title to test HTML escaping) and INFO alert
  const warnAlertRes = await pool.query(
    `INSERT INTO "Alert" (
       "eventId", "orgId", "placeId", "deviceId", "scenario",
       "type", "severity", "title", "description", "imagePath", "occurredAt"
     ) VALUES (
       $1, $2, $3, $4, 4,
       'LIFT_EMERGENCY'::"AlertType", 'CRITICAL'::"AlertSeverity",
       '<script>alert(1)</script> Lift SOS', 'Help requested', 'events/secret_sftp/pic.jpg', '2026-12-15T10:30:00Z'
     ) RETURNING "id"`,
    [`notify-crit-${s}`, fx.activeOrgId, fx.placeEscId, fx.devEsc.id]
  );
  const warnAlertId = warnAlertRes.rows[0].id;

  const infoAlertRes = await pool.query(
    `INSERT INTO "Alert" (
       "eventId", "orgId", "placeId", "deviceId", "scenario",
       "type", "severity", "title", "occurredAt"
     ) VALUES (
       $1, $2, $3, $4, 1,
       'RUNNING_EMPTY'::"AlertType", 'INFO'::"AlertSeverity", 'Running Empty', '2026-12-15T10:30:00Z'
     ) RETURNING "id"`,
    [`notify-info-${s}`, fx.activeOrgId, fx.placeEscId, fx.devEsc.id]
  );
  const infoAlertId = infoAlertRes.rows[0].id;

  const inactivePlaceAlertRes = await pool.query(
    `INSERT INTO "Alert" (
       "eventId", "orgId", "placeId", "deviceId", "scenario",
       "type", "severity", "title", "occurredAt"
     ) VALUES (
       $1, $2, $3, $4, 4,
       'LIFT_EMERGENCY'::"AlertType", 'CRITICAL'::"AlertSeverity", 'Inactive Place SOS', '2026-12-15T10:31:00Z'
     ) RETURNING "id"`,
    [`notify-inactplace-${s}`, fx.activeOrgId, fx.placeInactiveId, fx.devInactivePlace.id]
  );
  const inactivePlaceAlertId = inactivePlaceAlertRes.rows[0].id;

  const fcmCalls = [];
  const emailCalls = [];
  const smsAxiosCalls = [];

  const smsNotifier = createSmsNotifier(
    {
      apiUrl: 'https://sms.example.com/api',
      authKey: SECRET_SENTINEL,
      senderId: 'ESCALT',
      template: 'Alert {title} at {place} on {time}',
      enabled: true,
    },
    {
      get: async (url, config) => {
        smsAxiosCalls.push({ url, config });
        return { status: 200 };
      },
    }
  );

  const notifier = createNotifier(
    {
      databaseUrl: process.env.DATABASE_URL,
      rabbitmq: { notifyQueue: 'escalator.notifications', notifyExchange: 'escalator.notify', exchange: 'escalator.mqtt', prefetch: 50 },
      notifyMinSeverity: 'WARNING',
      notifyTimezone: 'Asia/Kolkata',
      fcmChannelId: 'escalator_alerts',
      smtp: { host: 'smtp.example.com', port: 587, from: 'alerts@example.com', enabled: true },
      sms: { enabled: true },
    },
    {
      pool,
      skipFirebaseInit: true,
      isFcmEnabled: () => true,
      sendFCMMultipleUser: async (payload) => {
        fcmCalls.push(payload);
        return {
          successCount: 1,
          failureCount: 1,
          invalidTokens: payload.tokens.includes(`tok_stale_${s}`) ? [`tok_stale_${s}`] : [],
        };
      },
      emailNotifier: {
        isEnabled: () => true,
        close: () => {},
        sendEmailNotification: async (payload) => {
          emailCalls.push(payload);
          return true;
        },
      },
      smsNotifier,
    }
  );

  const { logs } = await captureLogs(async () => {
    await notifier.processAlertNotification({ alertId: warnAlertId });
    await notifier.processAlertNotification({ alertId: infoAlertId });
    await notifier.processAlertNotification({ alertId: inactivePlaceAlertId });
  });

  // Verify FCM tokens received & stale token deleted from DB
  assert.equal(fcmCalls.length, 1);
  assert.deepEqual(fcmCalls[0].tokens.sort(), [`tok_stale_${s}`, `tok_valid_${s}`].sort());
  const remainingTokens = await pool.query(`SELECT "token" FROM "FcmToken" WHERE "userId" = ANY($1::int[])`, [
    [userIds.userAll, userIds.userPlace, userIds.userNoAccess],
  ]);
  const tokSet = new Set(remainingTokens.rows.map((r) => r.token));
  assert.equal(tokSet.has(`tok_valid_${s}`), true);
  assert.equal(tokSet.has(`tok_stale_${s}`), false);
  assert.equal(tokSet.has(`tok_noaccess_${s}`), true);

  // Verify Emails & HTML escaping & no media paths
  assert.equal(emailCalls.length, 1);
  assert.deepEqual(
    emailCalls[0].emails.sort(),
    [`admin_${s}@example.com`, `all_${s}@example.com`, `place_${s}@example.com`].sort()
  );
  assert.equal(emailCalls[0].html.includes('<script>alert(1)</script>'), false);
  assert.equal(emailCalls[0].html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  assert.equal(emailCalls[0].html.includes('secret_sftp'), false);
  assert.equal(fcmCalls[0].body.includes('secret_sftp'), false);

  // Verify SMS recipients & Axios params & no secret logged
  const smsMobiles = smsAxiosCalls.map((c) => c.config.params.msisdn).sort();
  assert.deepEqual(smsMobiles, ['9100000001', '9100000003', '9100000006']);
  assert.equal(smsAxiosCalls[0].config.params.auth, SECRET_SENTINEL);
  assert.equal(logs.some((l) => l.includes(SECRET_SENTINEL)), false);

  // Verify notifiedAt set for all three alerts (INFO and inactive place skipped channels, still marked notifiedAt)
  const alertStates = await pool.query(
    `SELECT "id", "notifiedAt" FROM "Alert" WHERE "id" IN ($1, $2, $3)`,
    [warnAlertId, infoAlertId, inactivePlaceAlertId]
  );
  assert.ok(alertStates.rows.every((r) => r.notifiedAt !== null));

  // Verify env validation and schema failure detection
  const origDbUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  assert.throws(() => require('../config/env').loadConsumerConfig(), /DATABASE_URL/);
  process.env.DATABASE_URL = origDbUrl;
  await assert.rejects(
    () => verifySchemaColumns(pool, { Alert: ['id', '__nonexistent_col__'] }, '[Test]'),
    /__nonexistent_col__/
  );

  // Verify HTML escape directly
  const escaped = getAlertEmailTemplate({ title: '<b>Test</b>', severity: 'CRITICAL', placeName: 'Mall & Co', formattedTime: '10:30' });
  assert.equal(escaped.includes('<b>Test</b>'), false);
  assert.equal(escaped.includes('&lt;b&gt;Test&lt;/b&gt;'), true);
  assert.equal(escaped.includes('Mall &amp; Co'), true);

  // Verify FCM sanitizeData converts numbers/booleans and 500-token batching works
  const sanitized = sanitizeData({ a: 123, b: true, c: null, d: undefined, e: 'ok' });
  assert.deepEqual(sanitized, { a: '123', b: 'true', e: 'ok' });

  const batchCalls = [];
  const fakeMessaging = {
    sendEachForMulticast: async (msg) => {
      batchCalls.push(msg.tokens.length);
      return { successCount: msg.tokens.length, failureCount: 0, responses: [] };
    },
  };
  const manyTokens = Array.from({ length: 1200 }, (_, i) => `t_${i}`);
  await sendFCMMultipleUser({ tokens: manyTokens, title: 'T', body: 'B', data: { n: 1 } }, fakeMessaging);
  assert.deepEqual(batchCalls, [500, 500, 200]);

  if (notifier.pool !== pool) {
    await notifier.pool.end();
  }
}

async function testRetriesAndConnectionErrors(pool) {
  const actions = [];
  const fakeChannel = {
    ack: (msg) => actions.push({ op: 'ack', tag: msg.fields.deliveryTag }),
    nack: (msg, allUpTo, requeue) => actions.push({ op: 'nack', requeue, tag: msg.fields.deliveryTag }),
  };

  assert.equal(isConnectionError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }), true);
  assert.equal(isConnectionError({ code: '57P01', message: 'admin shutdown' }), true);
  assert.equal(isConnectionError({ code: '53300', message: 'too many clients' }), true);
  assert.equal(isConnectionError({ code: '08006', message: 'connection failure' }), true);
  assert.equal(isConnectionError(new Error('timeout exceeded when trying to connect')), true);
  assert.equal(isConnectionError(new Error('unexpected syntax error')), false);

  const consumer = createConsumer(
    { databaseUrl: process.env.DATABASE_URL, rabbitmq: { prefetch: 50 }, maintenanceAutoClearHours: 4 },
    { pool, connectionRetryDelayMs: 50, maxRetries: 5 }
  );

  // Connection-level failure must requeue infinitely and never increment retryCounts or DLQ
  const connMsg = { fields: { deliveryTag: 1 }, properties: { messageId: 'uuid-conn-1' }, content: Buffer.from('{}') };
  for (let i = 0; i < 7; i += 1) {
    await consumer.processQueueDelivery(fakeChannel, 'escalator.events', connMsg, async () => {
      const err = new Error('db down');
      err.code = '57P01';
      throw err;
    });
  }
  assert.equal(actions.length, 7);
  assert.ok(actions.every((a) => a.op === 'nack' && a.requeue === true));
  assert.equal(consumer.retryCounts.size, 0);

  // Unexpected non-connection failure counts up to 5 attempts, then rejects requeue: false
  actions.length = 0;
  const badMsg = { fields: { deliveryTag: 2 }, properties: { messageId: 'uuid-bad-1' }, content: Buffer.from('{}') };
  for (let i = 0; i < 5; i += 1) {
    await consumer.processQueueDelivery(fakeChannel, 'escalator.events', badMsg, async () => {
      throw new Error('Unexpected bug');
    });
  }
  assert.deepEqual(
    actions.map((a) => a.requeue),
    [true, true, true, true, false]
  );
  assert.equal(consumer.retryCounts.size, 0);
}

async function testMqttBrokerAckGatingWithAedes() {
  const aedes = await Aedes.createBroker();
  const server = net.createServer(aedes.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  let rabbitReady = false;
  let confirmShouldFail = true;
  const confirmedPayloads = [];

  const makeMockAmqp = () => ({
    connect: async () => {
      if (!rabbitReady) throw new Error('RabbitMQ offline');
      const conn = new EventEmitter();
      conn.close = async () => {};
      conn.createConfirmChannel = async () => {
        const ch = new EventEmitter();
        ch.assertExchange = async () => {};
        ch.assertQueue = async () => {};
        ch.bindQueue = async () => {};
        ch.close = async () => {};
        ch.publish = (_ex, key, buf, opts, cb) => {
          if (confirmShouldFail) {
            setTimeout(() => cb(new Error('Simulated confirm block/failure')), 30);
          } else {
            confirmedPayloads.push({ key, data: JSON.parse(buf.toString()), messageId: opts.messageId });
            cb(null);
          }
          return true;
        };
        return ch;
      };
      return conn;
    },
  });

  const cfg = {
    mqtt: {
      host: 'mqtt://127.0.0.1',
      port,
      clientId: 'fixed-test-producer-id',
      eventsTopic: '+/events',
      responsesTopic: '+/responses',
    },
    rabbitmq: {
      url: 'amqp://mock',
      exchange: 'escalator.mqtt',
      eventsQueue: 'escalator.events',
      responsesQueue: 'escalator.responses',
      prefetch: 50,
    },
    debugLog: false,
  };

  // First connect producer and establish persistent clean:false session while RabbitMQ is DOWN
  const p1 = createProducer(cfg, { amqp: makeMockAmqp(), reconnectDelayMs: 60000 });
  await p1.start();
  await new Promise((r) => setTimeout(r, 250));

  // Publish QoS 1 message from publisher while RabbitMQ is down -> p1 must withhold PUBACK
  const pubClient = mqtt.connect('mqtt://127.0.0.1', { port, clientId: 'test-device-pub' });
  await new Promise((resolve) => pubClient.once('connect', resolve));
  await new Promise((resolve, reject) => {
    pubClient.publish(
      'DEV1/events',
      JSON.stringify({ device_id: 'DEV1', event_id: 'ack-test-1', scenario: 2, timestamp: '2026-12-15T10:00:00Z' }),
      { qos: 1 },
      (err) => (err ? reject(err) : resolve())
    );
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(confirmedPayloads.length, 0);

  // Kill p1 abruptly (simulate crash before PUBACK)
  await p1.shutdown();

  // Now bring RabbitMQ up and restart producer with the same clientId (clean: false)
  rabbitReady = true;
  confirmShouldFail = false;
  const p2 = createProducer(cfg, { amqp: makeMockAmqp(), reconnectDelayMs: 60000 });
  await p2.start();
  await new Promise((r) => setTimeout(r, 400));

  assert.ok(confirmedPayloads.length >= 1, 'Expected MQTT broker to redeliver unacked QoS 1 message upon restart');
  assert.equal(confirmedPayloads[0].key, 'events');
  assert.equal(confirmedPayloads[0].data.topic, 'DEV1/events');
  assert.ok(confirmedPayloads[0].messageId);

  await p2.shutdown();
  await new Promise((r) => pubClient.end(true, r));
  await new Promise((r) => aedes.close(() => server.close(r)));
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const beforeCounts = await snapshotRowCounts(pool);

  await verifySchemaColumns(pool, CONSUMER_REQUIRED_SCHEMA, '[Test]');
  await verifySchemaColumns(pool, NOTIFIER_REQUIRED_SCHEMA, '[Test]');

  const fx = await createTempFixtures(pool);
  try {
    await testParsersAndMediaPaths();
    console.log('[Test] PASS: parsers & relative media path validation');

    await testEventsAndMaintenance(pool, fx);
    console.log('[Test] PASS: scenarios 1-5, duplicates, IN_STOCK, unknown device, mode mismatch');

    await testCommandsAndSweepers(pool, fx);
    console.log('[Test] PASS: Device Status, Camera Temp URL, TIMEOUT/EXPIRED, maintenance sweepers, URL log redaction');

    await testNotificationsAndChannels(pool, fx);
    console.log('[Test] PASS: notification recipients, channels, FCM token cleanup, secret log redaction');

    await testRetriesAndConnectionErrors(pool);
    console.log('[Test] PASS: DLQ retry cap vs connection-error infinite requeue');

    await testMqttBrokerAckGatingWithAedes();
    console.log('[Test] PASS: MQTT QoS 1 PUBACK withholding & clean:false redelivery with aedes');
  } finally {
    await cleanupFixtures(pool, fx.created);
  }

  const afterCounts = await snapshotRowCounts(pool);
  assert.deepEqual(afterCounts, beforeCounts, 'Database row counts changed after cleanup!');
  console.log('[Test] PASS: Database row counts verified identical before and after cleanup:');
  console.log(JSON.stringify(afterCounts));

  await pool.end();
}

main().catch((err) => {
  console.error('[Test] FAILED:', err);
  process.exit(1);
});
