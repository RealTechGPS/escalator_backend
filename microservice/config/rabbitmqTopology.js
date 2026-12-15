function buildTopology(rabbitmqConfig) {
  const dlxExchange = `${rabbitmqConfig.exchange}.dlx`;
  return {
    exchange: rabbitmqConfig.exchange,
    dlxExchange,
    eventsQueue: rabbitmqConfig.eventsQueue,
    eventsDlq: `${rabbitmqConfig.eventsQueue}.dlq`,
    eventsRoutingKey: 'events',
    eventsDlqRoutingKey: 'events.dlq',
    responsesQueue: rabbitmqConfig.responsesQueue,
    responsesDlq: `${rabbitmqConfig.responsesQueue}.dlq`,
    responsesRoutingKey: 'responses',
    responsesDlqRoutingKey: 'responses.dlq',
    notifyExchange: rabbitmqConfig.notifyExchange,
    notifyQueue: rabbitmqConfig.notifyQueue,
    notifyDlq: `${rabbitmqConfig.notifyQueue}.dlq`,
    notifyRoutingKey: 'alert',
    notifyDlqRoutingKey: 'alert.dlq',
  };
}

function queueArgs(dlxExchange, dlqRoutingKey) {
  return {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': dlxExchange,
      'x-dead-letter-routing-key': dlqRoutingKey,
    },
  };
}

async function assertIngressTopology(channel, rabbitmqConfig) {
  const t = buildTopology(rabbitmqConfig);

  await channel.assertExchange(t.exchange, 'direct', { durable: true });
  await channel.assertExchange(t.dlxExchange, 'direct', { durable: true });

  await channel.assertQueue(t.eventsDlq, { durable: true });
  await channel.bindQueue(t.eventsDlq, t.dlxExchange, t.eventsDlqRoutingKey);

  await channel.assertQueue(t.responsesDlq, { durable: true });
  await channel.bindQueue(t.responsesDlq, t.dlxExchange, t.responsesDlqRoutingKey);

  await channel.assertQueue(t.eventsQueue, queueArgs(t.dlxExchange, t.eventsDlqRoutingKey));
  await channel.bindQueue(t.eventsQueue, t.exchange, t.eventsRoutingKey);

  await channel.assertQueue(t.responsesQueue, queueArgs(t.dlxExchange, t.responsesDlqRoutingKey));
  await channel.bindQueue(t.responsesQueue, t.exchange, t.responsesRoutingKey);

  return t;
}

async function assertNotifyTopology(channel, rabbitmqConfig) {
  const t = buildTopology(rabbitmqConfig);

  await channel.assertExchange(t.notifyExchange, 'direct', { durable: true });
  await channel.assertExchange(t.dlxExchange, 'direct', { durable: true });

  await channel.assertQueue(t.notifyDlq, { durable: true });
  await channel.bindQueue(t.notifyDlq, t.dlxExchange, t.notifyDlqRoutingKey);

  await channel.assertQueue(t.notifyQueue, queueArgs(t.dlxExchange, t.notifyDlqRoutingKey));
  await channel.bindQueue(t.notifyQueue, t.notifyExchange, t.notifyRoutingKey);

  return t;
}

module.exports = {
  buildTopology,
  assertIngressTopology,
  assertNotifyTopology,
};
