const mqtt = require('mqtt');
const { randomUUID } = require('node:crypto');

function connect(input, connections) {
  const broker = String(input.broker || '');
  if (!/^mqtts?:\/\//i.test(broker) && !/^wss?:\/\//i.test(broker)) throw new Error('Broker URL must use mqtt://, mqtts://, ws:// or wss://.');
  const id = randomUUID();
  const client = mqtt.connect(broker, {
    clientId: input.clientId || `postgirl-${id.slice(0, 8)}`,
    username: input.username || undefined,
    password: input.password || undefined,
    reconnectPeriod: 0,
    connectTimeout: 10000,
    clean: true
  });
  const connection = { id, client, messages: [], error: null };
  connections.set(id, connection);
  client.on('message', (topic, payload) => {
    connection.messages.push({ topic, payload: payload.toString('utf8'), receivedAt: new Date().toISOString() });
    if (connection.messages.length > 200) connection.messages.shift();
  });
  client.on('error', (error) => { connection.error = error.message; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      connections.delete(id); client.end(true); reject(new Error('MQTT connection timed out.'));
    }, 11000);
    client.once('connect', () => { clearTimeout(timer); resolve({ id, broker, connected: true }); });
    client.once('error', (error) => { clearTimeout(timer); connections.delete(id); client.end(true); reject(error); });
  });
}

function subscribe(connection, topic, qos = 0) {
  if (!connection?.client?.connected) throw new Error('MQTT client is not connected.');
  return new Promise((resolve, reject) => connection.client.subscribe(topic, { qos }, (error, grants) => error ? reject(error) : resolve(grants)));
}

function publish(connection, topic, payload, options = {}) {
  if (!connection?.client?.connected) throw new Error('MQTT client is not connected.');
  return new Promise((resolve, reject) => connection.client.publish(topic, String(payload ?? ''), { qos: options.qos || 0, retain: options.retain === true }, (error) => error ? reject(error) : resolve({ ok: true })));
}

function disconnect(connection) {
  if (connection?.client) connection.client.end(true);
}

module.exports = { connect, subscribe, publish, disconnect };
