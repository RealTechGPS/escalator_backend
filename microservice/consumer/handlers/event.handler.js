const { parseEscalatorEventMessage } = require('../utils/parse-escalator-message');

// SQL statements grouped per table to stay in sync with ../prisma/schema.prisma
const DEVICE_SQL = {
  findBySerialCaseInsensitive: `
    SELECT "id", "serialNo"
    FROM "Device"
    WHERE LOWER("serialNo") = LOWER($1)
    LIMIT 1
  `,
  touchLastSeen: `
    UPDATE "Device"
    SET "lastSeenAt" = NOW(),
        "updatedAt" = NOW()
    WHERE "id" = $1
  `,
};

const ASSIGNMENT_SQL = {
  findOpenByDeviceId: `
    SELECT "id", "placeId", "orgId"
    FROM "DeviceAssignment"
    WHERE "deviceId" = $1
      AND "returnedAt" IS NULL
    LIMIT 1
  `,
};

const PLACE_SQL = {
  lockForEvent: `
    SELECT "id", "type", "underMaintenance"
    FROM "Place"
    WHERE "id" = $1
    FOR UPDATE
  `,
  markMaintenanceDetected: `
    UPDATE "Place"
    SET "underMaintenance" = true,
        "maintenanceSince" = $1,
        "updatedAt" = NOW()
    WHERE "id" = $2
  `,
};

const ALERT_SQL = {
  insertIdempotent: `
    INSERT INTO "Alert" (
      "eventId", "orgId", "placeId", "deviceId", "scenario",
      "operatingMode", "type", "severity", "title", "description",
      "imagePath", "videoPath", "rawPayload", "occurredAt"
    ) VALUES (
      $1, $2, $3, $4, $5,
      $6, $7::"AlertType", $8::"AlertSeverity", $9, $10,
      $11, $12, $13::jsonb, $14
    )
    ON CONFLICT ("deviceId", "eventId") DO NOTHING
    RETURNING "id"
  `,
  fillMissingMedia: `
    UPDATE "Alert"
    SET "imagePath" = COALESCE("imagePath", $3),
        "videoPath" = COALESCE("videoPath", $4)
    WHERE "deviceId" = $1
      AND "eventId" = $2
      AND ("imagePath" IS NULL OR "videoPath" IS NULL)
  `,
  findExistingNotifyState: `
    SELECT "id", "notifiedAt"
    FROM "Alert"
    WHERE "deviceId" = $1
      AND "eventId" = $2
    LIMIT 1
  `,
};

function mapScenario(scenario, underMaintenance) {
  switch (scenario) {
    case 1:
      return { type: 'RUNNING_EMPTY', severity: 'INFO' };
    case 2:
      return { type: 'PERSON_WAITING_IDLE', severity: 'WARNING' };
    case 3:
      return underMaintenance
        ? { type: 'WALKING_DURING_MAINTENANCE', severity: 'CRITICAL' }
        : { type: 'ESCALATOR_USED_AS_STAIRS', severity: 'WARNING' };
    case 4:
      return { type: 'LIFT_EMERGENCY', severity: 'CRITICAL' };
    case 5:
      return { type: 'MAINTENANCE_DETECTED', severity: 'INFO' };
    default:
      return { type: 'OTHER', severity: 'WARNING' };
  }
}

async function handleEventMessage(envelope, { pool, publishNotification, mediaBasePath, debugLog = false }) {
  const topic = envelope?.topic || '';
  const parsed = parseEscalatorEventMessage(envelope, topic, envelope?.receivedAt, { mediaBasePath });
  if (!parsed) {
    return true;
  }

  if (debugLog) {
    console.log(
      `[Consumer] Raw event accepted (topic="${topic}", deviceId="${parsed.deviceId}", eventId="${parsed.eventId}", payload=${JSON.stringify(parsed.rawPayload)})`
    );
  }

  const deviceRes = await pool.query(DEVICE_SQL.findBySerialCaseInsensitive, [parsed.deviceId]);
  const device = deviceRes.rows[0];
  if (!device) {
    console.warn(
      `[Consumer] Unknown device ignored (topic="${topic}", deviceId="${parsed.deviceId}", eventId="${parsed.eventId}")`
    );
    return true;
  }

  await pool.query(DEVICE_SQL.touchLastSeen, [device.id]);

  const assignmentRes = await pool.query(ASSIGNMENT_SQL.findOpenByDeviceId, [device.id]);
  const assignment = assignmentRes.rows[0];
  if (!assignment) {
    console.warn(
      `[Consumer] Unassigned device event ignored (topic="${topic}", deviceId="${parsed.deviceId}", eventId="${parsed.eventId}")`
    );
    return true;
  }

  let alertIdToNotify = null;
  let wasDuplicate = false;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const placeRes = await client.query(PLACE_SQL.lockForEvent, [assignment.placeId]);
    const place = placeRes.rows[0];
    if (!place) {
      throw new Error(`Place ${assignment.placeId} referenced by DeviceAssignment ${assignment.id} not found`);
    }

    if (parsed.operatingMode && parsed.operatingMode.toUpperCase() !== place.type) {
      console.warn(
        `[Consumer] Operating mode mismatch (topic="${topic}", deviceId="${parsed.deviceId}", eventId="${parsed.eventId}", payloadMode="${parsed.operatingMode}", placeType="${place.type}")`
      );
    }

    const { type, severity } = mapScenario(parsed.scenario, Boolean(place.underMaintenance));

    if (parsed.scenario === 5) {
      await client.query(PLACE_SQL.markMaintenanceDetected, [parsed.occurredAt, place.id]);
    }

    const insertRes = await client.query(ALERT_SQL.insertIdempotent, [
      parsed.eventId,
      assignment.orgId,
      assignment.placeId,
      device.id,
      parsed.scenario,
      parsed.operatingMode,
      type,
      severity,
      parsed.title,
      parsed.description,
      parsed.imagePath,
      parsed.videoPath,
      JSON.stringify(parsed.rawPayload),
      parsed.occurredAt,
    ]);

    if (insertRes.rows.length > 0) {
      alertIdToNotify = insertRes.rows[0].id;
    } else {
      wasDuplicate = true;
      if (parsed.imagePath !== null || parsed.videoPath !== null) {
        await client.query(ALERT_SQL.fillMissingMedia, [
          device.id,
          parsed.eventId,
          parsed.imagePath,
          parsed.videoPath,
        ]);
      }
      const existingRes = await client.query(ALERT_SQL.findExistingNotifyState, [device.id, parsed.eventId]);
      const existing = existingRes.rows[0];
      if (existing && existing.notifiedAt === null) {
        alertIdToNotify = existing.id;
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (alertIdToNotify !== null) {
    try {
      await publishNotification(alertIdToNotify);
    } catch (pubErr) {
      console.error(
        `[Consumer] Failed to publish alert notification (topic="${topic}", deviceId="${parsed.deviceId}", eventId="${parsed.eventId}", alertId=${alertIdToNotify}): ${pubErr.message}`
      );
      const notifyError = new Error(`Notify publish failed: ${pubErr.message}`);
      notifyError.code = pubErr.code || 'RABBITMQ_UNAVAILABLE';
      throw notifyError;
    }
  }

  console.log(
    `[Consumer] Event processed (topic="${topic}", deviceId="${parsed.deviceId}", eventId="${parsed.eventId}", duplicate=${wasDuplicate}, notifiedQueued=${alertIdToNotify !== null})`
  );
  return true;
}

module.exports = {
  handleEventMessage,
  mapScenario,
};
