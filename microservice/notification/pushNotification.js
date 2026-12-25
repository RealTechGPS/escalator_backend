process.env.TZ = 'UTC';

const amqp = require('amqplib');
const { Pool } = require('pg');
const { loadNotifierConfig } = require('../config/env');
const { assertNotifyTopology } = require('../config/rabbitmqTopology');
const { NOTIFIER_REQUIRED_SCHEMA, verifySchemaColumns } = require('../config/schemaCheck');
const { isConnectionError } = require('../consumer/utils/parse-escalator-message');
const { initFirebase, isFirebaseEnabled, sendFCMMultipleUser } = require('./config/firebase/fcmTokenNotify');
const { createEmailNotifier } = require('./utils/emailNotifier');
const { getAlertEmailTemplate } = require('./utils/emailTemplate');
const { createSmsNotifier } = require('./utils/smsNotifier');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SEVERITY_RANK = {
  INFO: 1,
  WARNING: 2,
  CRITICAL: 3,
};

const ALERT_SQL = {
  findWithContext: `
    SELECT
      a."id",
      a."eventId",
      a."orgId",
      a."placeId",
      a."deviceId",
      a."scenario",
      a."type",
      a."severity",
      a."title",
      a."description",
      a."occurredAt",
      a."notifiedAt",
      p."name" AS "placeName",
      p."isActive" AS "placeIsActive",
      o."name" AS "orgName",
      o."isActive" AS "orgIsActive",
      d."serialNo" AS "deviceSerialNo",
      d."name" AS "deviceName"
    FROM "Alert" a
    JOIN "Place" p ON p."id" = a."placeId"
    JOIN "Organization" o ON o."id" = a."orgId"
    JOIN "Device" d ON d."id" = a."deviceId"
    WHERE a."id" = $1
    LIMIT 1
  `,
  markNotifiedIfUnset: `
    UPDATE "Alert"
    SET "notifiedAt" = NOW()
    WHERE "id" = $1
      AND "notifiedAt" IS NULL
  `,
};

const RECIPIENT_SQL = {
  findEligibleRecipients: `
    SELECT
      u."id",
      u."name",
      COALESCE(u."emails", ARRAY[]::text[]) AS "emails",
      u."mobile",
      u."emailNotificationEnabled",
      u."smsNotificationEnabled"
    FROM "User" u
    WHERE u."isActive" = true
      AND (
        (
          u."role" = 'USER'::"Role"
          AND u."orgId" = $1
          AND (
            u."accessType" = 'ALL'::"AccessType"
            OR EXISTS (
              SELECT 1 FROM "PlaceAccess" pa
              WHERE pa."userId" = u."id" AND pa."placeId" = $2
            )
            OR EXISTS (
              SELECT 1 FROM "DeviceAccess" da
              WHERE da."userId" = u."id" AND da."deviceId" = $3
            )
          )
        )
        OR (
          u."role" = 'ADMIN'::"Role"
          AND EXISTS (
            SELECT 1 FROM "AdminOrg" ao
            WHERE ao."userId" = u."id" AND ao."orgId" = $1
          )
        )
        OR (
          $4::"AlertSeverity" = 'CRITICAL'::"AlertSeverity"
          AND u."role" = 'SUPER_ADMIN'::"Role"
        )
      )
    ORDER BY u."id" ASC
  `,
};

const FCM_TOKEN_SQL = {
  findByUserIds: `
    SELECT "token"
    FROM "FcmToken"
    WHERE "userId" = ANY($1::int[])
  `,
  deleteInvalidTokens: `
    DELETE FROM "FcmToken"
    WHERE "token" = ANY($1::text[])
  `,
};

function formatAlertTime(dateValue, timeZone) {
  const date = dateValue instanceof Date ? dateValue : new Date(dateValue);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(date);
}

function defaultAlertTitle(alert) {
  if (alert.title && String(alert.title).trim()) return String(alert.title).trim();
  return String(alert.type || 'ALERT').replace(/_/g, ' ');
}

function meetsMinSeverity(alertSeverity, minSeverity) {
  return (SEVERITY_RANK[alertSeverity] || 0) >= (SEVERITY_RANK[minSeverity] || 2);
}

function createNotifier(customConfig, customDeps = {}) {
  const config = customConfig || loadNotifierConfig();
  const amqpLib = customDeps.amqp || amqp;
  const reconnectDelayMs = customDeps.reconnectDelayMs ?? 5000;
  const connectionRetryDelayMs = customDeps.connectionRetryDelayMs ?? 2000;
  const maxRetries = customDeps.maxRetries ?? 5;

  // Pool max sized to 10; combined with consumer's 20 keeps total microservice connections under 30.
  const pool = customDeps.pool || new Pool({
    connectionString: config.databaseUrl,
    options: '-c timezone=UTC',
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

  const emailNotifier = customDeps.emailNotifier || createEmailNotifier(config.smtp);
  const smsNotifier = customDeps.smsNotifier || createSmsNotifier(config.sms);
  const fcmSender = customDeps.sendFCMMultipleUser || sendFCMMultipleUser;
  const isFcmEnabledFn = customDeps.isFcmEnabled || isFirebaseEnabled;

  const retryCounts = new Map();
  const inFlight = new Set();

  let connection = null;
  let channel = null;
  let topology = null;
  let consumerTag = null;
  let shuttingDown = false;
  let reconnectTimer = null;

  async function processAlertNotification(payload) {
    const alertId = Number(payload?.alertId);
    if (!Number.isInteger(alertId) || alertId <= 0) {
      console.warn('[PushService] Invalid alert notification payload, discarding');
      return true;
    }

    const alertRes = await pool.query(ALERT_SQL.findWithContext, [alertId]);
    const alert = alertRes.rows[0];
    if (!alert) {
      console.warn(`[PushService] Alert id=${alertId} not found, skipping`);
      return true;
    }

    if (alert.notifiedAt !== null) {
      return true;
    }

    if (!alert.placeIsActive || !alert.orgIsActive) {
      console.log(
        `[PushService] Skipped inactive place/organization alert (alertId=${alert.id}, eventId="${alert.eventId}")`
      );
      await pool.query(ALERT_SQL.markNotifiedIfUnset, [alert.id]);
      return true;
    }

    if (!meetsMinSeverity(alert.severity, config.notifyMinSeverity)) {
      console.log(
        `[PushService] Skipped alert below NOTIFY_MIN_SEVERITY (alertId=${alert.id}, severity=${alert.severity}, min=${config.notifyMinSeverity})`
      );
      await pool.query(ALERT_SQL.markNotifiedIfUnset, [alert.id]);
      return true;
    }

    const recipientsRes = await pool.query(RECIPIENT_SQL.findEligibleRecipients, [
      alert.orgId,
      alert.placeId,
      alert.deviceId,
      alert.severity,
    ]);
    const recipients = recipientsRes.rows;

    if (recipients.length === 0) {
      console.log(`[PushService] No active recipients for alertId=${alert.id}`);
      await pool.query(ALERT_SQL.markNotifiedIfUnset, [alert.id]);
      return true;
    }

    const alertTitle = defaultAlertTitle(alert);
    const formattedTime = formatAlertTime(alert.occurredAt, config.notifyTimezone);
    const deviceLabel = alert.deviceName || alert.deviceSerialNo;
    const messageBody = `${alertTitle} at ${alert.placeName} on ${formattedTime}`;

    // Push (FCM)
    if (isFcmEnabledFn()) {
      const recipientIds = recipients.map((u) => u.id);
      const tokenRes = await pool.query(FCM_TOKEN_SQL.findByUserIds, [recipientIds]);
      const tokens = tokenRes.rows.map((r) => r.token);

      if (tokens.length > 0) {
        let fcmResult = null;
        try {
          fcmResult = await fcmSender({
            tokens,
            title: `${alert.severity}: ${alertTitle}`,
            body: messageBody,
            tag: `alert_${alert.placeId}`,
            channelId: config.fcmChannelId,
            data: {
              alertId: String(alert.id),
              eventId: alert.eventId,
              orgId: String(alert.orgId),
              placeId: String(alert.placeId),
              deviceId: String(alert.deviceId),
              type: alert.type,
              severity: alert.severity,
            },
          });
        } catch (fcmErr) {
          console.error(`[PushService] FCM channel failed (alertId=${alert.id}): ${fcmErr.message}`);
        }

        if (fcmResult?.invalidTokens && fcmResult.invalidTokens.length > 0) {
          try {
            const delRes = await pool.query(FCM_TOKEN_SQL.deleteInvalidTokens, [fcmResult.invalidTokens]);
            console.log(`[PushService] Deleted invalid FCM tokens=${delRes.rowCount}`);
          } catch (delErr) {
            console.error(`[PushService] Failed deleting invalid FCM tokens: ${delErr.message}`);
          }
        }
      }
    }

    // Email (Nodemailer)
    if (emailNotifier.isEnabled()) {
      const emailAddresses = [];
      for (const user of recipients) {
        if (user.emailNotificationEnabled && Array.isArray(user.emails)) {
          for (const addr of user.emails) {
            if (typeof addr === 'string' && addr.trim()) {
              emailAddresses.push(addr.trim());
            }
          }
        }
      }
      const uniqueEmails = [...new Set(emailAddresses)];
      if (uniqueEmails.length > 0) {
        try {
          const html = getAlertEmailTemplate({
            title: alertTitle,
            severity: alert.severity,
            type: alert.type,
            placeName: alert.placeName,
            orgName: alert.orgName,
            deviceName: deviceLabel,
            formattedTime,
            description: alert.description,
          });
          await emailNotifier.sendEmailNotification({
            subject: `${alert.severity}: ${alertTitle} - ${alert.placeName}`,
            html,
            emails: uniqueEmails,
          });
        } catch (emailErr) {
          console.error(`[EmailService] Email channel failed (alertId=${alert.id}): ${emailErr.message}`);
        }
      }
    }

    // SMS (Axios + DLT template)
    if (smsNotifier.isEnabled()) {
      for (const user of recipients) {
        if (user.smsNotificationEnabled && user.mobile && String(user.mobile).trim()) {
          try {
            await smsNotifier.sendSmsNotification({
              mobile: user.mobile,
              title: alertTitle,
              place: alert.placeName,
              time: formattedTime,
              severity: alert.severity,
              device: deviceLabel,
            });
          } catch (smsErr) {
            const detail = smsErr.response?.status || smsErr.code || 'request_failed';
            console.error(`[SMSService] SMS channel failed (alertId=${alert.id}, userId=${user.id}, detail=${detail})`);
          }
        }
      }
    }

    await pool.query(ALERT_SQL.markNotifiedIfUnset, [alert.id]);
    console.log(
      `[PushService] Notification processed (deviceId="${alert.deviceSerialNo}", eventId="${alert.eventId}", alertId=${alert.id}, recipients=${recipients.length})`
    );
    return true;
  }

  async function processQueueMessage(ch, queueName, msg) {
    const messageId = msg.properties?.messageId || `delivery-${queueName}-${msg.fields.deliveryTag}`;
    let payload;
    try {
      payload = JSON.parse(msg.content.toString());
    } catch {
      console.warn(`[PushService] Invalid notification JSON discarded (queue="${queueName}", messageId="${messageId}")`);
      retryCounts.delete(messageId);
      ch.ack(msg);
      return;
    }

    try {
      await processAlertNotification(payload);
      retryCounts.delete(messageId);
      ch.ack(msg);
    } catch (err) {
      if (isConnectionError(err)) {
        console.error(
          `[PushService] Database connection error in "${queueName}" (messageId="${messageId}"): ${err.message}. Waiting ${connectionRetryDelayMs}ms before requeue`
        );
        if (!shuttingDown) {
          await sleep(connectionRetryDelayMs);
        }
        try {
          ch.nack(msg, false, true);
        } catch {
          // Ignore closed channel
        }
        return;
      }

      const attempts = (retryCounts.get(messageId) || 0) + 1;
      if (attempts >= maxRetries) {
        console.error(
          `[PushService] Dead-lettering notification after ${attempts} attempts (queue="${queueName}", messageId="${messageId}", error="${err.message}")`
        );
        retryCounts.delete(messageId);
        try {
          ch.nack(msg, false, false);
        } catch {
          // Ignore closed channel
        }
        return;
      }

      retryCounts.set(messageId, attempts);
      console.error(
        `[PushService] Processing failure (queue="${queueName}", messageId="${messageId}", attempt=${attempts}/${maxRetries}): ${err.message}`
      );
      try {
        ch.nack(msg, false, true);
      } catch {
        // Ignore closed channel
      }
    }
  }

  function scheduleReconnect() {
    if (shuttingDown || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectAndConsume();
    }, reconnectDelayMs);
  }

  async function connectAndConsume() {
    if (shuttingDown) return;
    try {
      console.log('[PushService] Connecting to RabbitMQ...');
      const conn = await amqpLib.connect(config.rabbitmq.url);
      if (shuttingDown) {
        await conn.close().catch(() => {});
        return;
      }

      const ch = await conn.createChannel();
      const topo = await assertNotifyTopology(ch, config.rabbitmq);
      await ch.prefetch(config.rabbitmq.prefetch);

      conn.on('error', (err) => {
        console.error(`[PushService] RabbitMQ connection error: ${err.message}`);
      });

      conn.on('close', () => {
        channel = null;
        connection = null;
        consumerTag = null;
        if (!shuttingDown) {
          console.error('[PushService] RabbitMQ connection closed. Retrying in 5 seconds...');
          scheduleReconnect();
        }
      });

      connection = conn;
      channel = ch;
      topology = topo;

      const sub = await ch.consume(
        topology.notifyQueue,
        (msg) => {
          if (!msg) return;
          const work = processQueueMessage(ch, topology.notifyQueue, msg).finally(() =>
            inFlight.delete(work)
          );
          inFlight.add(work);
        },
        { noAck: false }
      );
      consumerTag = sub.consumerTag;

      console.log(`[PushService] Waiting for alerts in "${topology.notifyQueue}" (prefetch=${config.rabbitmq.prefetch})`);
    } catch (err) {
      console.error(`[PushService] RabbitMQ connection failed: ${err.message}`);
      channel = null;
      connection = null;
      if (!shuttingDown) {
        scheduleReconnect();
      }
    }
  }

  async function start() {
    await verifySchemaColumns(pool, NOTIFIER_REQUIRED_SCHEMA, '[PushService]');
    console.log('[PushService] Database schema check passed');

    if (!customDeps.skipFirebaseInit) {
      initFirebase(config.firebaseServiceAccountPath, config.fcmChannelId);
    }

    console.log(
      `[PushService] Channels enabled: fcm=${isFcmEnabledFn()}, email=${emailNotifier.isEnabled()}, sms=${smsNotifier.isEnabled()} (minSeverity=${config.notifyMinSeverity}, timezone=${config.notifyTimezone})`
    );

    await connectAndConsume();
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[PushService] Shutting down...');
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (channel && consumerTag) {
      await channel.cancel(consumerTag).catch(() => {});
    }

    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
    }

    if (channel) {
      await channel.close().catch(() => {});
      channel = null;
    }
    if (connection) {
      await connection.close().catch(() => {});
      connection = null;
    }
    emailNotifier.close();
    await pool.end().catch(() => {});
    console.log('[PushService] Shutdown complete');
  }

  return {
    start,
    shutdown,
    pool,
    processAlertNotification,
    processQueueMessage,
    retryCounts,
  };
}

if (require.main === module) {
  let config;
  try {
    config = loadNotifierConfig();
  } catch (err) {
    console.error(`[PushService] Configuration error: ${err.message}`);
    process.exit(1);
  }

  const notifier = createNotifier(config);

  const handleSignal = (signal) => {
    console.log(`[PushService] Received ${signal}`);
    notifier
      .shutdown()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(`[PushService] Shutdown error: ${err.message}`);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  notifier.start().catch((err) => {
    console.error(`[PushService] Startup failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  createNotifier,
  formatAlertTime,
  meetsMinSeverity,
};
