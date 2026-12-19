const CONSUMER_REQUIRED_SCHEMA = {
  Device: ['id', 'serialNo', 'lastSeenAt', 'lastHealth', 'lastHealthAt', 'updatedAt'],
  DeviceAssignment: ['id', 'deviceId', 'placeId', 'orgId', 'returnedAt'],
  Place: ['id', 'type', 'underMaintenance', 'maintenanceSince', 'updatedAt'],
  Alert: [
    'id',
    'eventId',
    'orgId',
    'placeId',
    'deviceId',
    'scenario',
    'operatingMode',
    'type',
    'severity',
    'title',
    'description',
    'imagePath',
    'videoPath',
    'rawPayload',
    'occurredAt',
    'notifiedAt',
  ],
  DeviceCommand: [
    'id',
    'requestId',
    'deviceId',
    'command',
    'status',
    'step',
    'errorCode',
    'result',
    'respondedAt',
    'completedAt',
    'deadlineAt',
  ],
};

const NOTIFIER_REQUIRED_SCHEMA = {
  Alert: [
    'id',
    'eventId',
    'orgId',
    'placeId',
    'deviceId',
    'scenario',
    'type',
    'severity',
    'title',
    'description',
    'occurredAt',
    'notifiedAt',
  ],
  Place: ['id', 'name', 'type', 'isActive'],
  Organization: ['id', 'name', 'isActive'],
  Device: ['id', 'serialNo', 'name'],
  User: [
    'id',
    'name',
    'role',
    'orgId',
    'accessType',
    'isActive',
    'emails',
    'mobile',
    'emailNotificationEnabled',
    'smsNotificationEnabled',
  ],
  PlaceAccess: ['userId', 'placeId'],
  DeviceAccess: ['userId', 'deviceId'],
  AdminOrg: ['userId', 'orgId'],
  FcmToken: ['id', 'userId', 'token'],
};

const COMMAND_PUBLISHER_REQUIRED_SCHEMA = {
  DeviceCommand: ['id', 'requestId', 'deviceId', 'command', 'status', 'deadlineAt'],
  Device: ['id', 'serialNo', 'status'],
};

async function verifySchemaColumns(pool, requiredSchema, servicePrefix) {
  const tableNames = Object.keys(requiredSchema);
  const result = await pool.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])`,
    [tableNames]
  );

  const present = new Map();
  for (const row of result.rows) {
    if (!present.has(row.table_name)) {
      present.set(row.table_name, new Set());
    }
    present.get(row.table_name).add(row.column_name);
  }

  const missing = [];
  for (const [tableName, columns] of Object.entries(requiredSchema)) {
    const tableCols = present.get(tableName);
    if (!tableCols) {
      missing.push(`Missing table "${tableName}"`);
      continue;
    }
    for (const col of columns) {
      if (!tableCols.has(col)) {
        missing.push(`Missing column "${tableName}"."${col}"`);
      }
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `${servicePrefix} Schema verification failed against Prisma-managed database: ${missing.join('; ')}`
    );
  }
}

module.exports = {
  CONSUMER_REQUIRED_SCHEMA,
  NOTIFIER_REQUIRED_SCHEMA,
  COMMAND_PUBLISHER_REQUIRED_SCHEMA,
  verifySchemaColumns,
};
