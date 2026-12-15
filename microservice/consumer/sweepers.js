// SQL statements grouped per table to stay in sync with ../prisma/schema.prisma
const SWEEPER_SQL = {
  timeoutExpiredCommands: `
    UPDATE "DeviceCommand"
    SET "status" = 'TIMEOUT'::"CommandStatus",
        "completedAt" = NOW()
    WHERE "status" IN (
      'PENDING'::"CommandStatus",
      'RECEIVED'::"CommandStatus",
      'ACCEPTED'::"CommandStatus",
      'PROCESSING'::"CommandStatus"
    )
      AND "deadlineAt" IS NOT NULL
      AND "deadlineAt" <= NOW()
    RETURNING "id", "requestId"
  `,
  expireCameraTempUrls: `
    UPDATE "DeviceCommand"
    SET "status" = 'EXPIRED'::"CommandStatus",
        "completedAt" = COALESCE("completedAt", NOW())
    WHERE "command" = 'CAMERA_TEMP_URL'::"CommandType"
      AND "status" = 'SUCCESS'::"CommandStatus"
      AND "deadlineAt" IS NOT NULL
      AND "deadlineAt" <= NOW()
    RETURNING "id", "requestId"
  `,
  // TEMPORARY RULE: Hardware does not emit a maintenance-cleared event yet, so
  // underMaintenance auto-clears after MAINTENANCE_AUTO_CLEAR_HOURS.
  autoClearMaintenancePlaces: `
    UPDATE "Place"
    SET "underMaintenance" = false,
        "updatedAt" = NOW()
    WHERE "underMaintenance" = true
      AND "maintenanceSince" IS NOT NULL
      AND "maintenanceSince" <= NOW() - ($1::double precision * INTERVAL '1 hour')
    RETURNING "id"
  `,
};

function startSweepers(pool, options = {}) {
  const commandIntervalMs = options.commandIntervalMs ?? 30000;
  const maintenanceIntervalMs = options.maintenanceIntervalMs ?? 300000;
  const maintenanceAutoClearHours = options.maintenanceAutoClearHours ?? 4;

  let stopped = false;
  let commandRunning = false;
  let maintenanceRunning = false;

  async function runCommandSweep() {
    if (stopped || commandRunning) return { timedOut: 0, expired: 0 };
    commandRunning = true;
    try {
      const timeoutRes = await pool.query(SWEEPER_SQL.timeoutExpiredCommands);
      const expireRes = await pool.query(SWEEPER_SQL.expireCameraTempUrls);
      if (timeoutRes.rowCount > 0 || expireRes.rowCount > 0) {
        console.log(
          `[Consumer] Command sweeper updated timedOut=${timeoutRes.rowCount}, expired=${expireRes.rowCount}`
        );
      }
      return { timedOut: timeoutRes.rowCount, expired: expireRes.rowCount };
    } catch (err) {
      console.error(`[Consumer] Command sweeper error: ${err.message}`);
      return { timedOut: 0, expired: 0, error: err };
    } finally {
      commandRunning = false;
    }
  }

  async function runMaintenanceSweep() {
    if (stopped || maintenanceRunning) return { cleared: 0 };
    maintenanceRunning = true;
    try {
      const res = await pool.query(SWEEPER_SQL.autoClearMaintenancePlaces, [maintenanceAutoClearHours]);
      if (res.rowCount > 0) {
        console.log(
          `[Consumer] Maintenance auto-clear sweeper cleared places=${res.rowCount} (thresholdHours=${maintenanceAutoClearHours})`
        );
      }
      return { cleared: res.rowCount };
    } catch (err) {
      console.error(`[Consumer] Maintenance sweeper error: ${err.message}`);
      return { cleared: 0, error: err };
    } finally {
      maintenanceRunning = false;
    }
  }

  const commandTimer = setInterval(() => {
    void runCommandSweep();
  }, commandIntervalMs);
  commandTimer.unref();

  const maintenanceTimer = setInterval(() => {
    void runMaintenanceSweep();
  }, maintenanceIntervalMs);
  maintenanceTimer.unref();

  async function stop() {
    stopped = true;
    clearInterval(commandTimer);
    clearInterval(maintenanceTimer);
    while (commandRunning || maintenanceRunning) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  return {
    stop,
    runCommandSweep,
    runMaintenanceSweep,
  };
}

module.exports = {
  startSweepers,
  SWEEPER_SQL,
};
