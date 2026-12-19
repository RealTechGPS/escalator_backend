import amqp from 'amqplib';
import { env } from './env.js';

const COMMAND_ROUTING_KEY = 'command';
const COMMAND_DLQ_ROUTING_KEY = 'command.dlq';
const PUBLISH_CONFIRM_TIMEOUT_MS = 5000;

let connection = null;
let confirmChannel = null;
let connectPromise = null;
let assertedTopology = null;

export const buildCommandTopology = ({
  exchange = env.rabbitmq.commandExchange,
  queue = env.rabbitmq.commandQueue,
} = {}) => {
  const dlxExchange = `${exchange}.dlx`;
  return {
    exchange,
    dlxExchange,
    queue,
    dlq: `${queue}.dlq`,
    routingKey: COMMAND_ROUTING_KEY,
    dlqRoutingKey: COMMAND_DLQ_ROUTING_KEY,
  };
};

export const assertCommandTopology = async (channel, config = env.rabbitmq) => {
  const t = buildCommandTopology({
    exchange: config.commandExchange,
    queue: config.commandQueue,
  });

  await channel.assertExchange(t.exchange, 'direct', { durable: true });
  await channel.assertExchange(t.dlxExchange, 'direct', { durable: true });

  await channel.assertQueue(t.dlq, { durable: true });
  await channel.bindQueue(t.dlq, t.dlxExchange, t.dlqRoutingKey);

  await channel.assertQueue(t.queue, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': t.dlxExchange,
      'x-dead-letter-routing-key': t.dlqRoutingKey,
    },
  });
  await channel.bindQueue(t.queue, t.exchange, t.routingKey);

  return t;
};

const resetConnectionState = () => {
  confirmChannel = null;
  connection = null;
  assertedTopology = null;
};

const classifyRabbitError = (err, fallback = 'CONNECT_FAILED') => {
  if (err?.reasonCode) return err.reasonCode;
  const code = typeof err?.code === 'string' ? err.code : '';
  const msg = String(err?.message || '');
  if (err?.replyCode === 403 || /ACCESS_REFUSED/i.test(msg)) return 'AUTH_FAILED';
  if (err?.replyCode === 406 || /PRECONDITION_FAILED/i.test(msg)) return 'PRECONDITION_FAILED';
  if (fallback === 'CONNECT_FAILED') {
    return code ? `CONNECT_FAILED:${code}` : 'CONNECT_FAILED';
  }
  return code || fallback;
};

const makeTaggedError = (message, reasonCode) => {
  const err = new Error(message);
  err.reasonCode = reasonCode;
  return err;
};

const ensureConfirmChannel = async (rabbitConfig = env.rabbitmq) => {
  if (!rabbitConfig?.url) {
    throw makeTaggedError('RabbitMQ URL is not configured.', 'NOT_CONFIGURED');
  }

  if (confirmChannel && assertedTopology) {
    return { channel: confirmChannel, topology: assertedTopology };
  }

  if (connectPromise) {
    return connectPromise;
  }

  connectPromise = (async () => {
    let conn;
    try {
      conn = await amqp.connect(rabbitConfig.url);
    } catch (err) {
      throw makeTaggedError('RabbitMQ connection failed.', classifyRabbitError(err, 'CONNECT_FAILED'));
    }

    conn.on('error', (err) => {
      console.error(`[RabbitMQ] Connection error: ${classifyRabbitError(err, 'CONNECTION_ERROR')}`);
    });
    conn.on('close', () => {
      resetConnectionState();
    });

    let ch;
    let topology;
    try {
      ch = await conn.createConfirmChannel();
      ch.on('error', (err) => {
        console.error(`[RabbitMQ] Channel error: ${classifyRabbitError(err, 'CHANNEL_ERROR')}`);
      });
      ch.on('close', () => {
        resetConnectionState();
      });

      topology = await assertCommandTopology(ch, rabbitConfig);
    } catch (err) {
      await conn.close().catch(() => {});
      throw makeTaggedError('RabbitMQ setup failed.', classifyRabbitError(err, 'CONNECT_FAILED'));
    }

    connection = conn;
    confirmChannel = ch;
    assertedTopology = topology;
    return { channel: ch, topology };
  })();

  try {
    return await connectPromise;
  } finally {
    connectPromise = null;
  }
};

/**
 * Lazily publish `{ commandId, requestId }` to the durable command exchange.
 * Uses mandatory + publisher confirms and rejects if unroutable, unavailable, or timed out.
 */
export const publishDeviceCommand = async ({
  commandId,
  requestId,
  rabbitConfig = env.rabbitmq,
  timeoutMs = PUBLISH_CONFIRM_TIMEOUT_MS,
}) => {
  const { channel, topology } = await ensureConfirmChannel(rabbitConfig);
  const payload = Buffer.from(JSON.stringify({ commandId, requestId }));

  await new Promise((resolve, reject) => {
    let settled = false;
    let returned = false;

    const cleanup = () => {
      clearTimeout(timer);
      channel.removeListener('return', onReturn);
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };

    const onReturn = (msg) => {
      if (msg?.properties?.messageId === requestId) {
        returned = true;
      }
    };

    const timer = setTimeout(() => {
      finish(makeTaggedError('RabbitMQ publish confirm timed out.', 'CONFIRM_TIMEOUT'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    channel.on('return', onReturn);

    try {
      channel.publish(
        topology.exchange,
        topology.routingKey,
        payload,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: requestId,
          mandatory: true,
        },
        (err) => {
          if (err) {
            finish(makeTaggedError('RabbitMQ publish confirm failed.', classifyRabbitError(err, 'PUBLISH_FAILED')));
            return;
          }
          if (returned) {
            finish(makeTaggedError('Command message was unroutable.', 'UNROUTABLE'));
            return;
          }
          finish();
        }
      );
    } catch (syncErr) {
      finish(makeTaggedError('RabbitMQ publish failed.', classifyRabbitError(syncErr, 'PUBLISH_FAILED')));
    }
  });
};

export const closeRabbitMQ = async () => {
  const ch = confirmChannel;
  const conn = connection;
  resetConnectionState();
  if (ch) {
    await ch.close().catch(() => {});
  }
  if (conn) {
    await conn.close().catch(() => {});
  }
};
