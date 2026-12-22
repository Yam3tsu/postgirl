const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const Aedes = require('aedes').Aedes;
const mqttRuntime = require('../backend/mqtt.cjs');
const { waitFor } = require('./helpers.cjs');

test('MQTT runtime connects, subscribes, publishes, receives and disconnects against a local broker', async (t) => {
  const broker = await Aedes.createBroker();
  const tcpServer = net.createServer(broker.handle);
  await new Promise((resolve, reject) => { tcpServer.once('error', reject); tcpServer.listen(0, '127.0.0.1', resolve); });
  const connections = new Map();
  let connection;
  t.after(async () => {
    if (connection) mqttRuntime.disconnect(connection);
    await new Promise((resolve) => broker.close(resolve));
    await new Promise((resolve) => tcpServer.close(resolve));
  });
  const connected = await mqttRuntime.connect({ broker: `mqtt://127.0.0.1:${tcpServer.address().port}`, clientId: 'test-client' }, connections);
  connection = connections.get(connected.id);
  assert.equal(connected.connected, true);
  await mqttRuntime.subscribe(connection, 'tests/echo', 1);
  await mqttRuntime.publish(connection, 'tests/echo', 'hello mqtt', { qos: 1, retain: false });
  await waitFor(() => connection.messages.length > 0, { label: 'MQTT message delivery' });
  assert.deepEqual(connection.messages[0].topic, 'tests/echo');
  assert.equal(connection.messages[0].payload, 'hello mqtt');
  mqttRuntime.disconnect(connection); connections.delete(connected.id); connection = null;
  assert.throws(() => mqttRuntime.subscribe(null, 'topic'), /not connected/);
  assert.throws(() => mqttRuntime.publish(null, 'topic', 'value'), /not connected/);
  assert.throws(() => mqttRuntime.connect({ broker: 'http://127.0.0.1' }, new Map()), /Broker URL/);
});
