const { parseEscalatorResponseMessage } = require('../utils/parse-escalator-message');

// SQL statements grouped per table to stay in sync with ../prisma/schema.prisma
const COMMAND_SQL = {
  lockByRequestIdWithDevice: `
    SELECT dc."id", dc."requestId", dc."deviceId", dc."command", dc."status", dc."completedAt", d."serialNo"
    FROM "DeviceCommand" dc
    JOIN "Device" d ON d."id" = dc."deviceId"
    WHERE dc."requestId" = $1
    FOR UPDATE OF dc
  `,
  updateProgress: `
    UPDATE "DeviceCommand"
    SET "status" = $1::"CommandStatus",
        "step" = COALESCE($2, "step"),
        "errorCode" = COALESCE($3, "errorCode"),
        "result" = COALESCE($4::jsonb, "result"),
        "respondedAt" = $5,
        "completedAt" = COALESCE($6, "completedAt"),
        "deadlineAt" = COALESCE($7, "deadlineAt")
    WHERE "id" = $8
  `,
};

const DEVICE_SQL = {
  touchLastSeen: `
    UPDATE "Device"
    SET "lastSeenAt" = NOW(),
        "updatedAt" = NOW()
    WHERE "id" = $1
  `,
  updateHealthAndLastSeen: `
    UPDATE "Device"
    SET "lastHealth" = $1::jsonb,
        "lastHealthAt" = $2,
        "lastSeenAt" = NOW(),
        "updatedAt" = NOW()
    WHERE "id" = $3
  `,
};

const STATUS_RANK = {
  PENDING: 0,
  RECEIVED: 1,
  ACCEPTED: 2,
  PROCESSING: 3,
  SUCCESS: 4,
  REJECTED: 5,
  FAILED: 5,
  EXPIRED: 6,
};

const FINAL_STATUSES = new Set(['REJECTED', 'FAILED', 'EXPIRED']);

function canTransitionStatus(currentStatus, nextStatus) {
  if (currentStatus === 'TIMEOUT') {
    return nextStatus in STATUS_RANK && nextStatus !== 'PENDING';
  }
  if (FINAL_STATUSES.has(currentStatus)) {
    return false;
  }
  if (currentStatus === 'SUCCESS') {
    return nextStatus === 'EXPIRED';
  }
  if (nextStatus === 'EXPIRED') {
    return false;
  }
  return STATUS_RANK[nextStatus] >= STATUS_RANK[currentStatus];
}

function redactResponseForDebug(parsed) {
  return {
    requestId: parsed.requestId,
    deviceId: parsed.deviceId,
    command: parsed.command,
    status: parsed.status,
    step: parsed.step,
    errorCode: parsed.errorCode,
    expiresInSeconds: parsed.expiresInSeconds,
    tunnelStatus: parsed.tunnelStatus,
    hasUrl: Boolean(parsed.url),
  };
}

async function handleResponseMessage(envelope, { pool, debugLog = false }) {
  const topic = envelope?.topic || '';
  const parsed = parseEscalatorResponseMessage(envelope, topic, envelope?.receivedAt);
  if (!parsed) {
    return true;
  }

  if (debugLog) {
    console.log(
      `[Consumer] Raw response accepted (topic="${topic}", deviceId="${parsed.deviceId}", requestId="${parsed.requestId}", details=${JSON.stringify(redactResponseForDebug(parsed))})`
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const cmdRes = await client.query(COMMAND_SQL.lockByRequestIdWithDevice, [parsed.requestId]);
    const cmd = cmdRes.rows[0];
    if (!cmd) {
      await client.query('COMMIT');
      console.warn(
        `[Consumer] Unknown command request_id ignored (topic="${topic}", deviceId="${parsed.deviceId}", requestId="${parsed.requestId}")`
      );
      return true;
    }

    if (cmd.serialNo.toLowerCase() !== parsed.deviceId.toLowerCase()) {
      await client.query('COMMIT');
      console.warn(
        `[Consumer] Response device_id mismatch ignored (topic="${topic}", deviceId="${parsed.deviceId}", requestId="${parsed.requestId}")`
      );
      return true;
    }

    if (!canTransitionStatus(cmd.status, parsed.status)) {
      await client.query(DEVICE_SQL.touchLastSeen, [cmd.deviceId]);
      await client.query('COMMIT');
      console.warn(
        `[Consumer] Backward or invalid command transition ignored (topic="${topic}", deviceId="${parsed.deviceId}", requestId="${parsed.requestId}", current="${cmd.status}", next="${parsed.status}")`
      );
      return true;
    }

    let resultJson = null;
    let completedAt = null;
    let deadlineAt = null;

    if (parsed.status === 'SUCCESS') {
      if (cmd.command === 'DEVICE_STATUS') {
        resultJson = parsed.health !== null ? JSON.stringify(parsed.health) : null;
        completedAt = parsed.respondedAt;
        await client.query(DEVICE_SQL.updateHealthAndLastSeen, [
          resultJson,
          parsed.respondedAt,
          cmd.deviceId,
        ]);
      } else if (cmd.command === 'CAMERA_TEMP_URL') {
        resultJson = JSON.stringify({
          url: parsed.url,
          expires_in_seconds: parsed.expiresInSeconds,
          tunnel_status: parsed.tunnelStatus,
          note: parsed.note,
        });
        completedAt = parsed.respondedAt;
        if (parsed.expiresInSeconds !== null) {
          deadlineAt = new Date(Date.now() + parsed.expiresInSeconds * 1000);
        }
        await client.query(DEVICE_SQL.touchLastSeen, [cmd.deviceId]);
      } else {
        completedAt = parsed.respondedAt;
        await client.query(DEVICE_SQL.touchLastSeen, [cmd.deviceId]);
      }
    } else {
      if (FINAL_STATUSES.has(parsed.status)) {
        completedAt = parsed.respondedAt;
      }
      await client.query(DEVICE_SQL.touchLastSeen, [cmd.deviceId]);
    }

    await client.query(COMMAND_SQL.updateProgress, [
      parsed.status,
      parsed.step,
      parsed.errorCode,
      resultJson,
      parsed.respondedAt,
      completedAt,
      deadlineAt,
      cmd.id,
    ]);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  console.log(
    `[Consumer] Response processed (topic="${topic}", deviceId="${parsed.deviceId}", requestId="${parsed.requestId}", status="${parsed.status}")`
  );
  return true;
}

module.exports = {
  handleResponseMessage,
  canTransitionStatus,
};
