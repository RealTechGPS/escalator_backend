const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const amqp = require('amqplib');
const { Aedes } = require('aedes');
const mqtt = require('mqtt');
const dotenv = require('dotenv');
const { Pool } = require('pg');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
}

process.env.TZ = 'UTC';

const { createProducer } = require('../producer/mqtt-producer');
const { createConsumer } = require('../consumer/rabbitmq-consumer');
const { createNotifier } = require('../notification/pushNotification');
const { buildTopology } = require('../config/rabbitmqTopology');

const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';

async function deleteAllQueuesAndExchanges(conn, topo) {
  const ch = await conn.createChannel();
  for (const q of [
    topo.eventsQueue,
    topo.responsesQueue,
    topo.notifyQueue,
    topo.eventsDlq,
    topo.responsesDlq,
    topo.notifyDlq,
  ]) {
    await ch.deleteQueue(q).catch(() => {});
  }
  for (const ex of [topo.exchange, topo.notifyExchange, topo.dlxExchange]) {
    await ch.deleteExchange(ex).catch(() => {});
  }
  await ch.close();
}

async function runRealRabbitE2E() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const aedes = await Aedes.createBroker();
  const mqttServer = net.createServer(aedes.handle);
  await new Promise((resolve) => mqttServer.listen(0, '127.0.0.1', resolve));
  const mqttPort = mqttServer.address().port;

  const suffix = `e2e_${Date.now()}`;
  const rabbitCfg = {
    url: RABBITMQ_URL,
    exchange: `escalator.mqtt.${suffix}`,
    eventsQueue: `escalator.events.${suffix}`,
    responsesQueue: `escalator.responses.${suffix}`,
    notifyExchange: `escalator.notify.${suffix}`,
    notifyQueue: `escalator.notifications.${suffix}`,
    prefetch: 50,
  };
  const topo = buildTopology(rabbitCfg);

  const setupConn = await amqp.connect(RABBITMQ_URL);
  await deleteAllQueuesAndExchanges(setupConn, topo);

  const producerCfg = {
    mqtt: {
      host: 'mqtt://127.0.0.1',
      port: mqttPort,
      clientId: `e2e-prod-${suffix}`,
      eventsTopic: '+/events',
      responsesTopic: '+/responses',
    },
    rabbitmq: rabbitCfg,
    debugLog: false,
  };

  const consumerCfg = {
    databaseUrl: process.env.DATABASE_URL,
    rabbitmq: rabbitCfg,
    maintenanceAutoClearHours: 4,
    debugLog: false,
  };

  const notifierCfg = {
    databaseUrl: process.env.DATABASE_URL,
    rabbitmq: rabbitCfg,
    notifyMinSeverity: 'WARNING',
    notifyTimezone: 'Asia/Kolkata',
    fcmChannelId: 'escalator_alerts',
    smtp: { enabled: false },
    sms: { enabled: false },
    debugLog: false,
  };

  const orgRes = await pool.query(
    `INSERT INTO "Organization" ("name", "isActive", "updatedAt") VALUES ($1, true, NOW()) RETURNING "id"`,
    [`E2E Org ${suffix}`]
  );
  const orgId = orgRes.rows[0].id;
  const placeRes = await pool.query(
    `INSERT INTO "Place" ("orgId", "name", "type", "isActive", "updatedAt") VALUES ($1, $2, 'ESCALATOR'::"PlaceType", true, NOW()) RETURNING "id"`,
    [orgId, `E2E Esc ${suffix}`]
  );
  const placeId = placeRes.rows[0].id;
  const devRes = await pool.query(
    `INSERT INTO "Device" ("serialNo", "name", "status", "updatedAt") VALUES ($1, 'E2E Cam', 'ASSIGNED'::"DeviceStatus", NOW()) RETURNING "id", "serialNo"`,
    [`CAM-${suffix}`]
  );
  const deviceId = devRes.rows[0].id;
  const serialNo = devRes.rows[0].serialNo;
  await pool.query(
    `INSERT INTO "DeviceAssignment" ("deviceId", "placeId", "orgId") VALUES ($1, $2, $3)`,
    [deviceId, placeId, orgId]
  );

  try {
    // 1. Test starting processes in order: Notifier -> Consumer -> Producer (fresh broker)
    const notifier1 = createNotifier(notifierCfg, { skipFirebaseInit: true, isFcmEnabled: () => false });
    const consumer1 = createConsumer(consumerCfg);
    const producer1 = createProducer(producerCfg);

    await notifier1.start();
    await consumer1.start();
    await producer1.start();
    await new Promise((r) => setTimeout(r, 200));

    await producer1.shutdown();
    await consumer1.shutdown();
    await notifier1.shutdown();
    console.log('[E2E] PASS: startup order Notifier -> Consumer -> Producer on fresh broker');

    // 2. Test reverse order on already-declared queues (no PRECONDITION_FAILED)
    const producer2 = createProducer(producerCfg);
    const consumer2 = createConsumer(consumerCfg);
    const notifier2 = createNotifier(notifierCfg, { skipFirebaseInit: true, isFcmEnabled: () => false });

    await producer2.start();
    await consumer2.start();
    await notifier2.start();
    await new Promise((r) => setTimeout(r, 200));

    // Publish event via MQTT -> RabbitMQ -> Consumer -> Notify Queue -> Notifier -> PostgreSQL
    const pubClient = mqtt.connect('mqtt://127.0.0.1', { port: mqttPort, clientId: `pub-${suffix}` });
    await new Promise((resolve) => pubClient.once('connect', resolve));
    const evtId = `e2e-evt-${suffix}`;
    await new Promise((resolve, reject) => {
      pubClient.publish(
        `${serialNo}/events`,
        JSON.stringify({
          device_id: serialNo,
          event_id: evtId,
          scenario: 4,
          timestamp: '2026-12-15T10:45:00Z',
        }),
        { qos: 1 },
        (err) => (err ? reject(err) : resolve())
      );
    });

    // Wait for end-to-end DB persistence + notifiedAt completion
    let alertRow = null;
    for (let i = 0; i < 40; i += 1) {
      const r = await pool.query(
        `SELECT "id", "notifiedAt" FROM "Alert" WHERE "deviceId" = $1 AND "eventId" = $2`,
        [deviceId, evtId]
      );
      if (r.rows[0]?.notifiedAt) {
        alertRow = r.rows[0];
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(alertRow && alertRow.notifiedAt, 'Expected E2E alert to be stored and notified via real RabbitMQ');
    console.log('[E2E] PASS: end-to-end MQTT -> Producer -> RabbitMQ -> Consumer -> Notifier -> Postgres');

    await producer2.shutdown();
    await consumer2.shutdown();
    await notifier2.shutdown();

    // 3. Test Consumer -> Notifier -> Producer startup order on existing queues
    const consumer3Order = createConsumer(consumerCfg);
    const notifier3Order = createNotifier(notifierCfg, { skipFirebaseInit: true, isFcmEnabled: () => false });
    const producer3Order = createProducer(producerCfg);
    await consumer3Order.start();
    await notifier3Order.start();
    await producer3Order.start();
    await new Promise((r) => setTimeout(r, 200));
    await producer3Order.shutdown();
    await consumer3Order.shutdown();
    await notifier3Order.shutdown();
    console.log('[E2E] PASS: startup order Consumer -> Notifier -> Producer on already-declared queues');

    // 4. Test real RabbitMQ confirm block -> kill producer -> restart with same clientId (clean: false) -> broker redelivers
    const blockedAmqp = {
      connect: async (url) => {
        const realConn = await amqp.connect(url);
        const origCreateConfirm = realConn.createConfirmChannel.bind(realConn);
        realConn.createConfirmChannel = async () => {
          const ch = await origCreateConfirm();
          ch.publish = () => true; // withhold confirm callback to simulate blocked confirm before kill
          return ch;
        };
        return realConn;
      },
    };
    const fixedAckCfg = {
      ...producerCfg,
      mqtt: {
        ...producerCfg.mqtt,
        clientId: `ack-gate-${suffix}`,
      },
    };
    const producerBlocked = createProducer(fixedAckCfg, { amqp: blockedAmqp, reconnectDelayMs: 60000 });
    await producerBlocked.start();
    await new Promise((r) => setTimeout(r, 250));

    const blockedEvtId = `e2e-ackgate-${suffix}`;
    await new Promise((resolve, reject) => {
      pubClient.publish(
        `${serialNo}/events`,
        JSON.stringify({
          device_id: serialNo,
          event_id: blockedEvtId,
          scenario: 2,
          timestamp: '2026-12-15T10:46:00Z',
        }),
        { qos: 1 },
        (err) => (err ? reject(err) : resolve())
      );
    });
    await new Promise((r) => setTimeout(r, 200));
    await producerBlocked.shutdown();

    // Verify queue does not have the event yet while confirm was blocked
    const checkCh = await setupConn.createChannel();
    const preRedeliver = await checkCh.get(topo.eventsQueue, { noAck: false });
    assert.equal(preRedeliver, false);
    await checkCh.close();

    // Restart producer with real RabbitMQ and same clientId (clean: false) -> broker redelivers into RabbitMQ queue
    const producerRecovered = createProducer(fixedAckCfg);
    await producerRecovered.start();
    let recoveredMsg = null;
    const drainCh = await setupConn.createChannel();
    for (let w = 0; w < 30; w += 1) {
      recoveredMsg = await drainCh.get(topo.eventsQueue, { noAck: true });
      if (recoveredMsg) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await drainCh.close();
    await producerRecovered.shutdown();
    assert.ok(recoveredMsg, 'Expected MQTT broker to redeliver unacked message to real RabbitMQ upon restart');
    assert.ok(recoveredMsg.content.toString().includes(blockedEvtId));
    console.log('[E2E] PASS: real RabbitMQ blocked confirm -> producer restart (clean:false) -> broker redelivered to queue');

    await new Promise((res) => pubClient.end(true, res));

    // 5. Test connection-level error (>5 attempts) requeues and NEVER goes to DLQ on real RabbitMQ
    const dlqCh = await setupConn.createChannel();
    await dlqCh.assertQueue(topo.eventsDlq, { durable: true });
    const consumer3 = createConsumer(consumerCfg, { pool, connectionRetryDelayMs: 50, maxRetries: 5 });

    const connMsgId = `conn-${suffix}`;
    await dlqCh.publish(
      topo.exchange,
      'events',
      Buffer.from(JSON.stringify({ topic: 'X/events', payload: '{}', receivedAt: new Date().toISOString() })),
      { persistent: true, contentType: 'application/json', messageId: connMsgId }
    );

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      let delivered = null;
      for (let w = 0; w < 20; w += 1) {
        delivered = await dlqCh.get(topo.eventsQueue, { noAck: false });
        if (delivered) break;
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.ok(delivered, `Expected connection-error redelivery attempt ${attempt}`);
      await consumer3.processQueueDelivery(dlqCh, topo.eventsQueue, delivered, async () => {
        const dbErr = new Error('connection terminated');
        dbErr.code = '57P01';
        throw dbErr;
      });
    }

    // Wait briefly then confirm message is still in eventsQueue and eventsDlq is empty
    let connRequeued = null;
    for (let w = 0; w < 20; w += 1) {
      connRequeued = await dlqCh.get(topo.eventsQueue, { noAck: true });
      if (connRequeued) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.ok(connRequeued, 'Expected connection-error message to remain requeued in eventsQueue');
    assert.equal(await dlqCh.get(topo.eventsDlq, { noAck: true }), false);
    console.log('[E2E] PASS: 6 connection-level errors requeued without entering real RabbitMQ DLQ');

    // 6. Test poison non-connection message moves to DLQ after 5 attempts on real RabbitMQ
    const fakeMsgPayload = Buffer.from(JSON.stringify({ topic: 'X/events', payload: '{}', receivedAt: new Date().toISOString() }));
    await dlqCh.publish(topo.exchange, 'events', fakeMsgPayload, {
      persistent: true,
      contentType: 'application/json',
      messageId: `poison-${suffix}`,
    });

    // Simulate 5 failed attempts directly via processQueueDelivery against real RabbitMQ delivery
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      let delivered = null;
      for (let w = 0; w < 20; w += 1) {
        delivered = await dlqCh.get(topo.eventsQueue, { noAck: false });
        if (delivered) break;
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.ok(delivered, `Expected poison message delivery on attempt ${attempt}`);
      await consumer3.processQueueDelivery(dlqCh, topo.eventsQueue, delivered, async () => {
        throw new Error('Synthetic non-connection failure');
      });
    }

    let dlqItem = null;
    for (let w = 0; w < 20; w += 1) {
      dlqItem = await dlqCh.get(topo.eventsDlq, { noAck: true });
      if (dlqItem) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.ok(dlqItem, 'Expected poison message in RabbitMQ DLQ after 5 attempts');
    console.log('[E2E] PASS: 5 non-connection retries routed message to real RabbitMQ DLQ');
    await dlqCh.close();
  } finally {
    await deleteAllQueuesAndExchanges(setupConn, topo);
    await setupConn.close();
    await pool.query(`DELETE FROM "Alert" WHERE "deviceId" = $1`, [deviceId]);
    await pool.query(`DELETE FROM "DeviceAssignment" WHERE "deviceId" = $1`, [deviceId]);
    await pool.query(`DELETE FROM "Device" WHERE "id" = $1`, [deviceId]);
    await pool.query(`DELETE FROM "Place" WHERE "id" = $1`, [placeId]);
    await pool.query(`DELETE FROM "Organization" WHERE "id" = $1`, [orgId]);
    await new Promise((r) => aedes.close(() => mqttServer.close(r)));
    await pool.end();
  }
}

runRealRabbitE2E().catch((err) => {
  console.error('[E2E] FAILED:', err.message);
  process.exit(1);
});
