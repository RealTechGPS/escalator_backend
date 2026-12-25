process.env.TZ = 'UTC';

const mqtt = require('mqtt');
const amqp = require('amqplib');
const { Pool } = require('pg');
const { loadCommandPublisherConfig } = require('../config/env');
const { assertCommandTopology } = require('../config/rabbitmqTopology');
const { COMMAND_PUBLISHER_REQUIRED_SCHEMA, verifySchemaColumns } = require('../config/schemaCheck');
const { isConnectionError } = require('../consumer/utils/parse-escalator-message');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const COMMAND_LABELS = {
  DEVICE_STATUS: 'Device Status',
  CAMERA_TEMP_URL: 'Camera Temp URL',
};

const COMMAND_SQL = {
  findWithDevice: `
    SELECT
      dc."id",
      dc."requestId",
      dc."deviceId",
      dc."command",
      dc."status",
      dc."deadlineAt",
      d."serialNo",
      d."status" AS "deviceStatus"
    FROM "DeviceCommand" dc
    JOIN "Device" d ON d."id" = dc."deviceId"
    WHERE dc."id" = $1
    LIMIT 1
  `,
};

function isMqttUnavailableError(err) {
  if (!err) return false;
  if (err.code === 'MQTT_UNAVAILABLE' || err.code === 'MQTT_NOT_CONNECTED') return true;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('client disconnecting') ||
    msg.includes('not connected') ||
    msg.includes('connection closed') ||
    msg.includes('mqtt broker unavailable')
  );
}

function createCommandPublisher(customConfig, customDeps = {}) {
  const config = customConfig || loadCommandPublisherConfig();
  if (!config?.mqtt?.commandToken || !String(config.mqtt.commandToken).trim()) {
    throw new Error('Missing required environment variable: MQTT_COMMAND_TOKEN');
  }

  const mqttLib = customDeps.mqtt || mqtt;
  const amqpLib = customDeps.amqp || amqp;
  const reconnectDelayMs = customDeps.reconnectDelayMs ?? 5000;
  const connectionRetryDelayMs = customDeps.connectionRetryDelayMs ?? 2000;
  const maxRetries = customDeps.maxRetries ?? 5;
  const prefetch = customDeps.prefetch ?? 10;

  const pool =
    customDeps.pool ||
    new Pool({
      connectionString: config.databaseUrl,
      options: '-c timezone=UTC',
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });

  const retryCounts = new Map();
  const inFlight = new Set();

  let mqttClient = null;
  let mqttConnected = false;
  let rabbitConnection = null;
  let rabbitChannel = null;
  let topology = null;
  let consumerTag = null;
  let reconnectTimer = null;
  let shuttingDown = false;

  function publishToMqtt(topic, payloadObj) {
    if (!mqttClient || !mqttConnected) {
      const err = new Error('MQTT broker unavailable');
      err.code = 'MQTT_UNAVAILABLE';
      return Promise.reject(err);
    }

    const message = JSON.stringify(payloadObj);
    return new Promise((resolve, reject) => {
      mqttClient.publish(topic, message, { qos: 1, retain: false }, (err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  async function handleCommandEnvelope(envelope) {
    const commandId = Number(envelope?.commandId);
    const requestId = typeof envelope?.requestId === 'string' ? envelope.requestId.trim() : '';

    if (!Number.isInteger(commandId) || commandId <= 0 || !requestId) {
      console.warn('[CommandPublisher] Invalid command message, discarding');
      return true;
    }

    const res = await pool.query(COMMAND_SQL.findWithDevice, [commandId]);
    const row = res.rows[0];
    if (!row) {
      console.warn(`[CommandPublisher] Command row missing, dropping (requestId=${requestId})`);
      return true;
    }

    if (row.requestId !== requestId) {
      console.warn(
        `[CommandPublisher] requestId mismatch, dropping (requestId=${requestId}, deviceId=${row.deviceId})`
      );
      return true;
    }

    if (row.status !== 'PENDING') {
      console.warn(
        `[CommandPublisher] Skipping non-PENDING command (requestId=${row.requestId}, deviceId=${row.deviceId}, status=${row.status})`
      );
      return true;
    }

    if (row.deadlineAt && new Date(row.deadlineAt).getTime() <= Date.now()) {
      console.warn(
        `[CommandPublisher] Deadline passed, dropping (requestId=${row.requestId}, deviceId=${row.deviceId})`
      );
      return true;
    }

    if (row.deviceStatus !== 'ASSIGNED') {
      console.warn(
        `[CommandPublisher] Device not ASSIGNED, dropping (requestId=${row.requestId}, deviceId=${row.deviceId})`
      );
      return true;
    }

    const commandLabel = COMMAND_LABELS[row.command];
    if (!commandLabel) {
      console.warn(
        `[CommandPublisher] Unsupported command type, dropping (requestId=${row.requestId}, deviceId=${row.deviceId})`
      );
      return true;
    }

    const topic = `${row.serialNo}/command`;
    // Never log token or MQTT payload.
    const mqttPayload = {
      command: commandLabel,
      token: config.mqtt.commandToken,
      request_id: row.requestId,
    };

    await publishToMqtt(topic, mqttPayload);
    console.log(
      `[CommandPublisher] Published command (requestId=${row.requestId}, deviceId=${row.deviceId}, topic=${topic})`
    );
    return true;
  }

  async function processDelivery(channel, queueName, msg) {
    const messageId =
      msg.properties?.messageId || `delivery-${queueName}-${msg.fields.deliveryTag}`;
    let envelope;

    try {
      envelope = JSON.parse(msg.content.toString());
    } catch {
      console.warn(`[CommandPublisher] Malformed JSON envelope ignored (messageId=${messageId})`);
      retryCounts.delete(messageId);
      channel.ack(msg);
      return;
    }

    try {
      const shouldAck = await handleCommandEnvelope(envelope);
      if (shouldAck) {
        retryCounts.delete(messageId);
        channel.ack(msg);
        return;
      }
      throw new Error('Handler returned false');
    } catch (err) {
      if (isConnectionError(err) || isMqttUnavailableError(err)) {
        console.error(
          `[CommandPublisher] Connection error (messageId=${messageId}, code=${err?.code || 'CONN_ERROR'}). Waiting ${connectionRetryDelayMs}ms before requeue`
        );
        if (!shuttingDown) {
          await sleep(connectionRetryDelayMs);
        }
        try {
          channel.nack(msg, false, true);
        } catch {
          // Channel may have closed; broker will requeue unacked message.
        }
        return;
      }

      const attempts = (retryCounts.get(messageId) || 0) + 1;
      if (attempts >= maxRetries) {
        console.error(
          `[CommandPublisher] Dead-lettering command after ${attempts} attempts (messageId=${messageId})`
        );
        retryCounts.delete(messageId);
        try {
          channel.nack(msg, false, false);
        } catch {
          // Ignore closed channel.
        }
        return;
      }

      retryCounts.set(messageId, attempts);
      console.error(
        `[CommandPublisher] Failure (messageId=${messageId}, attempt=${attempts}/${maxRetries})`
      );
      try {
        channel.nack(msg, false, true);
      } catch {
        // Ignore closed channel.
      }
    }
  }

  function startMqtt() {
    const mqttOptions = {
      port: config.mqtt.port,
      username: config.mqtt.username,
      password: config.mqtt.password,
      clientId: config.mqtt.clientId,
      clean: true,
      reconnectPeriod: reconnectDelayMs,
      connectTimeout: 30000,
    };

    console.log(`[CommandPublisher] Connecting to MQTT broker (clientId="${config.mqtt.clientId}")`);
    mqttClient = mqttLib.connect(config.mqtt.host, mqttOptions);

    mqttClient.on('connect', () => {
      mqttConnected = true;
      console.log('[CommandPublisher] MQTT connected');
    });

    mqttClient.on('reconnect', () => {
      mqttConnected = false;
    });

    mqttClient.on('close', () => {
      mqttConnected = false;
    });

    mqttClient.on('offline', () => {
      mqttConnected = false;
    });

    mqttClient.on('error', (err) => {
      mqttConnected = false;
      console.error(`[CommandPublisher] MQTT error: ${err?.code || 'MQTT_ERROR'}`);
    });
  }

  function scheduleRabbitReconnect() {
    if (shuttingDown || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectRabbitMQ();
    }, reconnectDelayMs);
  }

  async function connectRabbitMQ() {
    if (shuttingDown) return;
    try {
      console.log('[CommandPublisher] Connecting to RabbitMQ...');
      const conn = await amqpLib.connect(config.rabbitmq.url);
      if (shuttingDown) {
        await conn.close().catch(() => {});
        return;
      }

      const ch = await conn.createChannel();
      const topo = await assertCommandTopology(ch, config.rabbitmq);
      await ch.prefetch(prefetch);

      conn.on('error', (err) => {
        console.error(`[CommandPublisher] RabbitMQ connection error: ${err?.code || 'AMQP_ERROR'}`);
      });

      conn.on('close', () => {
        rabbitChannel = null;
        rabbitConnection = null;
        consumerTag = null;
        if (!shuttingDown) {
          console.error('[CommandPublisher] RabbitMQ connection closed. Retrying...');
          scheduleRabbitReconnect();
        }
      });

      rabbitConnection = conn;
      rabbitChannel = ch;
      topology = topo;

      const sub = await ch.consume(
        topology.commandQueue,
        (msg) => {
          if (!msg) return;
          const work = processDelivery(ch, topology.commandQueue, msg).finally(() =>
            inFlight.delete(work)
          );
          inFlight.add(work);
        },
        { noAck: false }
      );
      consumerTag = sub.consumerTag;

      console.log(
        `[CommandPublisher] Ready (exchange=${topology.commandExchange}, queue=${topology.commandQueue})`
      );
    } catch (err) {
      console.error(`[CommandPublisher] RabbitMQ connect failed: ${err?.code || 'AMQP_ERROR'}`);
      rabbitChannel = null;
      rabbitConnection = null;
      if (!shuttingDown) {
        scheduleRabbitReconnect();
      }
    }
  }

  async function start() {
    if (!customDeps.skipSchemaCheck) {
      await verifySchemaColumns(pool, COMMAND_PUBLISHER_REQUIRED_SCHEMA, '[CommandPublisher]');
    }
    startMqtt();
    await connectRabbitMQ();
  }

  async function stop() {
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (rabbitChannel && consumerTag) {
      await rabbitChannel.cancel(consumerTag).catch(() => {});
      consumerTag = null;
    }
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    if (rabbitChannel) {
      await rabbitChannel.close().catch(() => {});
      rabbitChannel = null;
    }
    if (rabbitConnection) {
      await rabbitConnection.close().catch(() => {});
      rabbitConnection = null;
    }
    if (mqttClient) {
      await new Promise((resolve) => {
        mqttClient.end(false, {}, () => resolve());
      });
      mqttClient = null;
      mqttConnected = false;
    }
    if (!customDeps.pool) {
      await pool.end().catch(() => {});
    }
  }

  return {
    start,
    stop,
    handleCommandEnvelope,
    processDelivery,
    isMqttConnected: () => mqttConnected,
  };
}

if (require.main === module) {
  let publisher;
  try {
    publisher = createCommandPublisher();
  } catch (err) {
    console.error(`[CommandPublisher] Startup failed: ${err.message}`);
    process.exit(1);
  }

  const shutdown = async (signal) => {
    console.log(`[CommandPublisher] ${signal} received. Shutting down...`);
    await publisher.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  publisher.start().catch((err) => {
    console.error(`[CommandPublisher] Fatal startup error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  createCommandPublisher,
  COMMAND_LABELS,
  COMMAND_SQL,
};
