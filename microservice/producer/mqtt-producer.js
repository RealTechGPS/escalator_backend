const crypto = require('node:crypto');
const mqtt = require('mqtt');
const amqp = require('amqplib');
const { loadProducerConfig } = require('../config/env');
const { assertIngressTopology } = require('../config/rabbitmqTopology');

function resolveRoutingKey(topic) {
  if (typeof topic !== 'string') return null;
  if (topic.endsWith('/events')) return 'events';
  if (topic.endsWith('/responses')) return 'responses';
  return null;
}

function redactDebugPayload(routingKey, rawPayload) {
  if (routingKey !== 'responses') return rawPayload;
  try {
    const obj = JSON.parse(rawPayload);
    if (obj && typeof obj === 'object' && 'url' in obj) {
      return JSON.stringify({ ...obj, url: '[REDACTED]' });
    }
  } catch {
    // Non-JSON payload logs safely without temp url inspection
  }
  return rawPayload;
}

function createProducer(customConfig, customDeps = {}) {
  const config = customConfig || loadProducerConfig();
  const mqttLib = customDeps.mqtt || mqtt;
  const amqpLib = customDeps.amqp || amqp;
  const reconnectDelayMs = customDeps.reconnectDelayMs ?? 5000;

  let rabbitConnection = null;
  let rabbitChannel = null;
  let topology = null;
  let mqttClient = null;
  let reconnectTimer = null;
  let connectingRabbit = false;
  let shuttingDown = false;
  const inFlight = new Set();

  function scheduleRabbitReconnect() {
    if (shuttingDown || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectRabbitMQ();
    }, reconnectDelayMs);
  }

  async function connectRabbitMQ() {
    if (shuttingDown || connectingRabbit || rabbitChannel) return;
    connectingRabbit = true;
    try {
      console.log('[Producer] Connecting to RabbitMQ...');
      const connection = await amqpLib.connect(config.rabbitmq.url);
      if (shuttingDown) {
        await connection.close().catch(() => {});
        return;
      }

      const channel = await connection.createConfirmChannel();
      const asserted = await assertIngressTopology(channel, config.rabbitmq);

      connection.on('error', (err) => {
        console.error(`[Producer] RabbitMQ connection error: ${err.message}`);
      });

      connection.on('close', () => {
        rabbitChannel = null;
        rabbitConnection = null;
        if (!shuttingDown) {
          console.error('[Producer] RabbitMQ connection closed. Retrying in 5 seconds...');
          scheduleRabbitReconnect();
        }
      });

      channel.on('error', (err) => {
        console.error(`[Producer] RabbitMQ channel error: ${err.message}`);
      });

      rabbitConnection = connection;
      rabbitChannel = channel;
      topology = asserted;
      console.log(
        `[Producer] RabbitMQ connected (exchange=${topology.exchange}, queues=${topology.eventsQueue},${topology.responsesQueue})`
      );
    } catch (err) {
      console.error(`[Producer] RabbitMQ connection failed: ${err.message}`);
      rabbitChannel = null;
      rabbitConnection = null;
      if (!shuttingDown) {
        scheduleRabbitReconnect();
      }
    } finally {
      connectingRabbit = false;
    }
  }

  function publishToRabbitMQ(topic, payloadBuffer) {
    const routingKey = resolveRoutingKey(topic);
    if (!routingKey) {
      if (config.debugLog) {
        console.log(`[Producer] Ignored unrelated MQTT topic="${topic}"`);
      }
      return Promise.resolve({ ackMqtt: true, ignored: true });
    }

    if (!rabbitChannel || !topology) {
      console.warn(
        `[Producer] RabbitMQ channel not ready; withholding MQTT PUBACK (topic="${topic}", routingKey="${routingKey}")`
      );
      return Promise.reject(new Error('RabbitMQ channel not ready'));
    }

    const rawPayload = payloadBuffer.toString();
    const messageId = crypto.randomUUID();
    const envelope = {
      topic,
      payload: rawPayload,
      receivedAt: new Date().toISOString(),
    };

    if (config.debugLog) {
      console.log(
        `[Producer] Forwarding MQTT message (topic="${topic}", routingKey="${routingKey}", messageId="${messageId}", payload=${redactDebugPayload(routingKey, rawPayload)})`
      );
    }

    const channelRef = rabbitChannel;
    const exchangeName = topology.exchange;

    return new Promise((resolve, reject) => {
      try {
        channelRef.publish(
          exchangeName,
          routingKey,
          Buffer.from(JSON.stringify(envelope)),
          {
            persistent: true,
            contentType: 'application/json',
            messageId,
          },
          (err) => {
            if (err) {
              console.error(
                `[Producer] RabbitMQ publish confirm failed (topic="${topic}", routingKey="${routingKey}", messageId="${messageId}"): ${err.message}`
              );
              return reject(err);
            }
            console.log(
              `[Producer] Confirmed MQTT->RabbitMQ publish (topic="${topic}", routingKey="${routingKey}", messageId="${messageId}")`
            );
            return resolve({ ackMqtt: true, messageId });
          }
        );
      } catch (syncErr) {
        console.error(
          `[Producer] RabbitMQ publish threw synchronously (topic="${topic}", routingKey="${routingKey}"): ${syncErr.message}`
        );
        reject(syncErr);
      }
    });
  }

  function startMqtt() {
    const brokerUrl = config.mqtt.host;
    const mqttOptions = {
      port: config.mqtt.port,
      username: config.mqtt.username,
      password: config.mqtt.password,
      clientId: config.mqtt.clientId,
      clean: false,
      reconnectPeriod: reconnectDelayMs,
      connectTimeout: 30000,
    };

    const topics = [config.mqtt.eventsTopic, config.mqtt.responsesTopic];
    console.log(`[Producer] Connecting to MQTT broker (${brokerUrl}:${config.mqtt.port}, clientId="${config.mqtt.clientId}")`);
    mqttClient = mqttLib.connect(brokerUrl, mqttOptions);

    // Gate QoS 1 PUBACK in MQTT 3.1.1 (mqtt.js default) using handleMessage.
    // Calling callback(err) suppresses PUBACK in mqtt@5.15.2 lib/handlers/publish.js
    // without blocking the packet pump, so the broker keeps unacked QoS 1 messages
    // for redelivery under clean:false.
    mqttClient.handleMessage = (packet, callback) => {
      if (shuttingDown) {
        return callback(new Error('Producer shutting down'));
      }

      const work = publishToRabbitMQ(packet.topic, packet.payload)
        .then(() => {
          callback();
        })
        .catch((err) => {
          callback(err);
        })
        .finally(() => {
          inFlight.delete(work);
        });

      inFlight.add(work);
    };

    mqttClient.on('connect', () => {
      console.log('[Producer] Connected to MQTT broker');
      mqttClient.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          console.error(`[Producer] Failed to subscribe to MQTT topics: ${err.message}`);
        } else {
          console.log(`[Producer] Subscribed at QoS 1 to topics: ${topics.join(', ')}`);
        }
      });
    });

    mqttClient.on('reconnect', () => {
      console.log('[Producer] Reconnecting to MQTT broker...');
    });

    mqttClient.on('error', (err) => {
      console.error(`[Producer] MQTT error: ${err.message}`);
    });

    mqttClient.on('close', () => {
      if (!shuttingDown) {
        console.log('[Producer] MQTT connection closed');
      }
    });
  }

  async function start() {
    await connectRabbitMQ();
    startMqtt();
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[Producer] Shutting down...');
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (mqttClient) {
      await new Promise((resolve) => {
        mqttClient.end(false, {}, () => resolve());
        setTimeout(resolve, 2000).unref();
      });
    }

    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
    }

    if (rabbitChannel) {
      await rabbitChannel.close().catch(() => {});
      rabbitChannel = null;
    }
    if (rabbitConnection) {
      await rabbitConnection.close().catch(() => {});
      rabbitConnection = null;
    }
    console.log('[Producer] Shutdown complete');
  }

  return {
    start,
    shutdown,
    publishToRabbitMQ,
    getState: () => ({
      hasRabbitChannel: Boolean(rabbitChannel),
      inFlightCount: inFlight.size,
      shuttingDown,
    }),
  };
}

if (require.main === module) {
  let config;
  try {
    config = loadProducerConfig();
  } catch (err) {
    console.error(`[Producer] Configuration error: ${err.message}`);
    process.exit(1);
  }

  const producer = createProducer(config);

  const handleSignal = (signal) => {
    console.log(`[Producer] Received ${signal}`);
    producer
      .shutdown()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(`[Producer] Shutdown error: ${err.message}`);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  producer.start().catch((err) => {
    console.error(`[Producer] Fatal startup error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  createProducer,
  resolveRoutingKey,
  redactDebugPayload,
};
