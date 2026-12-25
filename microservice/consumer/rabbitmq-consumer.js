process.env.TZ = 'UTC';

const amqp = require('amqplib');
const { Pool } = require('pg');
const { loadConsumerConfig } = require('../config/env');
const { assertIngressTopology, assertNotifyTopology } = require('../config/rabbitmqTopology');
const { CONSUMER_REQUIRED_SCHEMA, verifySchemaColumns } = require('../config/schemaCheck');
const { isConnectionError } = require('./utils/parse-escalator-message');
const { handleEventMessage } = require('./handlers/event.handler');
const { handleResponseMessage } = require('./handlers/response.handler');
const { startSweepers } = require('./sweepers');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createConsumer(customConfig, customDeps = {}) {
  const config = customConfig || loadConsumerConfig();
  const amqpLib = customDeps.amqp || amqp;
  const reconnectDelayMs = customDeps.reconnectDelayMs ?? 5000;
  const connectionRetryDelayMs = customDeps.connectionRetryDelayMs ?? 2000;
  const maxRetries = customDeps.maxRetries ?? 5;

  // RABBITMQ_PREFETCH defaults to 50; Pool max is sized to 20 so concurrent
  // event/response transactions queue smoothly without exhausting PostgreSQL connections.
  const pool = customDeps.pool || new Pool({
    connectionString: config.databaseUrl,
    options: '-c timezone=UTC',
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

  const retryCounts = new Map();
  const inFlight = new Set();

  let connection = null;
  let consumeChannel = null;
  let notifyChannel = null;
  let topology = null;
  let sweeperControl = null;
  let shuttingDown = false;
  let reconnectTimer = null;
  let eventsConsumerTag = null;
  let responsesConsumerTag = null;

  async function publishNotification(alertId) {
    if (!notifyChannel || !topology) {
      const err = new Error('Notify RabbitMQ confirm channel is not ready');
      err.code = 'RABBITMQ_UNAVAILABLE';
      throw err;
    }

    const payload = Buffer.from(JSON.stringify({ alertId }));
    const messageId = `alert-${alertId}`;
    const channelRef = notifyChannel;
    const exchangeName = topology.notifyExchange;
    const routingKey = topology.notifyRoutingKey;

    await new Promise((resolve, reject) => {
      channelRef.publish(
        exchangeName,
        routingKey,
        payload,
        {
          persistent: true,
          contentType: 'application/json',
          messageId,
        },
        (err) => (err ? reject(err) : resolve())
      );
    });
  }

  async function processQueueDelivery(channel, queueName, msg, processor) {
    const messageId = msg.properties?.messageId || `delivery-${queueName}-${msg.fields.deliveryTag}`;
    let envelope;

    try {
      envelope = JSON.parse(msg.content.toString());
    } catch {
      console.warn(`[Consumer] Malformed RabbitMQ envelope ignored (queue="${queueName}", messageId="${messageId}")`);
      retryCounts.delete(messageId);
      channel.ack(msg);
      return;
    }

    try {
      const shouldAck = await processor(envelope);
      if (shouldAck) {
        retryCounts.delete(messageId);
        channel.ack(msg);
        return;
      }
      throw new Error('Handler returned false');
    } catch (err) {
      if (isConnectionError(err)) {
        console.error(
          `[Consumer] Connection-level error in "${queueName}" (messageId="${messageId}"): ${err.message}. Waiting ${connectionRetryDelayMs}ms before requeue`
        );
        if (!shuttingDown) {
          await sleep(connectionRetryDelayMs);
        }
        try {
          channel.nack(msg, false, true);
        } catch {
          // Channel may have closed while waiting; RabbitMQ will requeue unacked message
        }
        return;
      }

      const attempts = (retryCounts.get(messageId) || 0) + 1;
      if (attempts >= maxRetries) {
        console.error(
          `[Consumer] Dead-lettering message after ${attempts} attempts (queue="${queueName}", messageId="${messageId}", error="${err.message}")`
        );
        retryCounts.delete(messageId);
        try {
          channel.nack(msg, false, false);
        } catch {
          // Ignore if channel already closed
        }
        return;
      }

      retryCounts.set(messageId, attempts);
      console.error(
        `[Consumer] Processing failure (queue="${queueName}", messageId="${messageId}", attempt=${attempts}/${maxRetries}): ${err.message}`
      );
      try {
        channel.nack(msg, false, true);
      } catch {
        // Ignore if channel already closed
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
      console.log('[Consumer] Connecting to RabbitMQ...');
      const conn = await amqpLib.connect(config.rabbitmq.url);
      if (shuttingDown) {
        await conn.close().catch(() => {});
        return;
      }

      const ch = await conn.createChannel();
      const pubCh = await conn.createConfirmChannel();

      const ingressTopo = await assertIngressTopology(ch, config.rabbitmq);
      const notifyTopo = await assertNotifyTopology(pubCh, config.rabbitmq);
      topology = { ...ingressTopo, ...notifyTopo };

      await ch.prefetch(config.rabbitmq.prefetch);

      conn.on('error', (err) => {
        console.error(`[Consumer] RabbitMQ connection error: ${err.message}`);
      });

      conn.on('close', () => {
        consumeChannel = null;
        notifyChannel = null;
        connection = null;
        eventsConsumerTag = null;
        responsesConsumerTag = null;
        if (!shuttingDown) {
          console.error('[Consumer] RabbitMQ connection closed. Retrying in 5 seconds...');
          scheduleReconnect();
        }
      });

      connection = conn;
      consumeChannel = ch;
      notifyChannel = pubCh;

      const evSub = await ch.consume(
        topology.eventsQueue,
        (msg) => {
          if (!msg) return;
          const work = processQueueDelivery(ch, topology.eventsQueue, msg, (envelope) =>
            handleEventMessage(envelope, {
              pool,
              publishNotification,
              mediaBasePath: config.mediaBasePath,
              debugLog: config.debugLog,
            })
          ).finally(() => inFlight.delete(work));
          inFlight.add(work);
        },
        { noAck: false }
      );
      eventsConsumerTag = evSub.consumerTag;

      const respSub = await ch.consume(
        topology.responsesQueue,
        (msg) => {
          if (!msg) return;
          const work = processQueueDelivery(ch, topology.responsesQueue, msg, (envelope) =>
            handleResponseMessage(envelope, {
              pool,
              debugLog: config.debugLog,
            })
          ).finally(() => inFlight.delete(work));
          inFlight.add(work);
        },
        { noAck: false }
      );
      responsesConsumerTag = respSub.consumerTag;

      console.log(
        `[Consumer] Consuming "${topology.eventsQueue}" and "${topology.responsesQueue}" (prefetch=${config.rabbitmq.prefetch})`
      );
    } catch (err) {
      console.error(`[Consumer] RabbitMQ setup failed: ${err.message}`);
      consumeChannel = null;
      notifyChannel = null;
      connection = null;
      if (!shuttingDown) {
        scheduleReconnect();
      }
    }
  }

  async function start() {
    await verifySchemaColumns(pool, CONSUMER_REQUIRED_SCHEMA, '[Consumer]');
    console.log('[Consumer] Database schema check passed');

    sweeperControl = startSweepers(pool, {
      maintenanceAutoClearHours: config.maintenanceAutoClearHours,
    });
    await connectAndConsume();
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[Consumer] Shutting down...');
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (consumeChannel) {
      if (eventsConsumerTag) {
        await consumeChannel.cancel(eventsConsumerTag).catch(() => {});
      }
      if (responsesConsumerTag) {
        await consumeChannel.cancel(responsesConsumerTag).catch(() => {});
      }
    }

    if (sweeperControl) {
      await sweeperControl.stop();
    }

    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
    }

    if (consumeChannel) {
      await consumeChannel.close().catch(() => {});
      consumeChannel = null;
    }
    if (notifyChannel) {
      await notifyChannel.close().catch(() => {});
      notifyChannel = null;
    }
    if (connection) {
      await connection.close().catch(() => {});
      connection = null;
    }
    await pool.end().catch(() => {});
    console.log('[Consumer] Shutdown complete');
  }

  return {
    start,
    shutdown,
    pool,
    publishNotification,
    processQueueDelivery,
    retryCounts,
  };
}

if (require.main === module) {
  let config;
  try {
    config = loadConsumerConfig();
  } catch (err) {
    console.error(`[Consumer] Configuration error: ${err.message}`);
    process.exit(1);
  }

  const consumer = createConsumer(config);

  const handleSignal = (signal) => {
    console.log(`[Consumer] Received ${signal}`);
    consumer
      .shutdown()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(`[Consumer] Shutdown error: ${err.message}`);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  consumer.start().catch((err) => {
    console.error(`[Consumer] Startup failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  createConsumer,
};
