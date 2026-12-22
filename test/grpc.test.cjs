const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const { executeGrpc } = require('../backend/grpc.cjs');

const proto = `syntax = "proto3";
package fixture;
service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc WatchHello (HelloRequest) returns (stream HelloReply);
  rpc WatchMany (HelloRequest) returns (stream HelloReply);
  rpc WatchLarge (HelloRequest) returns (stream HelloReply);
  rpc CollectHello (stream HelloRequest) returns (HelloReply);
  rpc ChatHello (stream HelloRequest) returns (stream HelloReply);
}
message HelloRequest { string name = 1; }
message HelloReply { string message = 1; }
`;

async function startFixture(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'postgirl-grpc-fixture-'));
  const protoPath = path.join(temporary, 'fixture.proto');
  fs.writeFileSync(protoPath, proto);
  const loaded = protoLoader.loadSync(protoPath, { keepCase: true, defaults: true });
  const Greeter = grpc.loadPackageDefinition(loaded).fixture.Greeter;
  const server = new grpc.Server({ 'grpc.max_send_message_length': 12 * 1024 * 1024 });
  server.addService(Greeter.service, {
    sayHello(call, callback) {
      assert.equal(call.metadata.get('x-test')[0], 'metadata');
      callback(null, { message: `Hello ${call.request.name}` });
    },
    watchHello(call) {
      call.write({ message: `Hello ${call.request.name}` });
      call.write({ message: 'Goodbye' });
      call.end();
    },
    watchMany(call) {
      for (let index = 0; index < 10001; index++) call.write({ message: 'x' });
      call.end();
    },
    watchLarge(call) {
      call.write({ message: 'x'.repeat(10 * 1024 * 1024 + 1) });
      call.end();
    },
    collectHello(call, callback) {
      const names = [];
      call.on('data', (request) => names.push(request.name));
      call.on('end', () => callback(null, { message: `Hello ${names.join(', ')}` }));
    },
    chatHello(call) {
      call.on('data', (request) => call.write({ message: `Hello ${request.name}` }));
      call.on('end', () => call.end());
    }
  });
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, bound) => error ? reject(error) : resolve(bound)));
  t.after(async () => {
    await new Promise((resolve) => server.tryShutdown(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  return { target: `127.0.0.1:${port}`, Greeter };
}

test('gRPC unary loads a runtime proto, sends metadata and returns the response', async (t) => {
  const { target } = await startFixture(t);
  const result = await executeGrpc({ target, proto, service: 'fixture.Greeter', method: 'SayHello', message: { name: 'Ada' }, metadata: { 'x-test': 'metadata' }, tls: false });
  assert.deepEqual(result.response, { message: 'Hello Ada' });
  assert.equal(result.streamMode, 'unary');
  assert.equal(result.target, target);
  assert.equal(result.service, 'fixture.Greeter');
  assert.equal(result.method, 'SayHello');
  assert.ok(result.responseTime >= 0);
});

test('gRPC resolves imported proto files from bounded relative paths', async (t) => {
  const { target } = await startFixture(t);
  const requestProto = `syntax = "proto3"; package fixture; import "messages/request.proto";
service Greeter { rpc SayHello (HelloRequest) returns (HelloReply); }
message HelloReply { string message = 1; }
`;
  const dependency = { path: 'messages/request.proto', content: 'syntax = "proto3"; package fixture; message HelloRequest { string name = 1; }' };
  const result = await executeGrpc({ target, proto: requestProto, protoFiles: [dependency], service: 'fixture.Greeter', method: 'SayHello', message: { name: 'Grace' }, metadata: { 'x-test': 'metadata' }, tls: false });
  assert.deepEqual(result.response, { message: 'Hello Grace' });
  await assert.rejects(executeGrpc({ target, proto: requestProto, protoFiles: [{ path: '../escape.proto', content: 'syntax = "proto3";' }], service: 'fixture.Greeter', method: 'SayHello', message: { name: 'Grace' }, tls: false }), /safe relative/);
  await assert.rejects(executeGrpc({ target, proto: requestProto, protoFiles: Array(33).fill(dependency), service: 'fixture.Greeter', method: 'SayHello', message: { name: 'Grace' }, tls: false }), /at most 32/);
  await assert.rejects(executeGrpc({ target, proto: requestProto, protoFiles: [{ path: 'large.proto', content: 'x'.repeat(1024 * 1024) }], service: 'fixture.Greeter', method: 'SayHello', message: { name: 'Grace' }, tls: false }), /exceed 1 MiB total/);
});

test('gRPC executes server, client, and bidirectional streaming RPCs', async (t) => {
  const { target } = await startFixture(t);
  const common = { target, proto, service: 'fixture.Greeter', tls: false, timeout: 5000 };
  const serverStream = await executeGrpc({ ...common, method: 'WatchHello', message: { name: 'Ada' } });
  assert.equal(serverStream.streamMode, 'server_streaming');
  assert.deepEqual(serverStream.responses, [{ message: 'Hello Ada' }, { message: 'Goodbye' }]);

  const clientStream = await executeGrpc({ ...common, method: 'CollectHello', messages: [{ name: 'Ada' }, { name: 'Lin' }] });
  assert.equal(clientStream.streamMode, 'client_streaming');
  assert.deepEqual(clientStream.response, { message: 'Hello Ada, Lin' });

  const bidiStream = await executeGrpc({ ...common, method: 'ChatHello', message: [{ name: 'Ada' }, { name: 'Lin' }] });
  assert.equal(bidiStream.streamMode, 'bidirectional');
  assert.deepEqual(bidiStream.responses, [{ message: 'Hello Ada' }, { message: 'Hello Lin' }]);
});

test('gRPC validates stream payloads, bounds stream size, and reports missing methods', async (t) => {
  const { target } = await startFixture(t);
  await assert.rejects(executeGrpc({ target: '', proto, service: 'fixture.Greeter', method: 'SayHello' }), /required/);
  await assert.rejects(executeGrpc({ target, proto, service: 'Missing.Service', method: 'Nope', tls: false }), /Service not found/);
  await assert.rejects(executeGrpc({ target, proto, service: 'fixture.Greeter', method: 'SayHello', message: [] , tls: false }), /expects one JSON object/);
  await assert.rejects(executeGrpc({ target, proto, service: 'fixture.Greeter', method: 'ChatHello', message: [null], tls: false }), /Every gRPC stream message/);
  await assert.rejects(executeGrpc({ target, proto, service: 'fixture.Greeter', method: 'ChatHello', messages: Array.from({ length: 1001 }, () => ({})), tls: false }), /limited to 1000/);
  await assert.rejects(executeGrpc({ target, proto, service: 'fixture.Greeter', method: 'ChatHello', messages: [{ name: 'x'.repeat(10 * 1024 * 1024 + 1) }], tls: false }), /request messages exceed 10 MiB/);
  await assert.rejects(executeGrpc({ target, proto: 'x'.repeat(1024 * 1024 + 1), service: 'fixture.Greeter', method: 'SayHello', tls: false }), /Protocol definition exceeds/);
});

test('gRPC stream response caps reject excessive message count and serialized size', async (t) => {
  const { target } = await startFixture(t);
  const common = { target, proto, service: 'fixture.Greeter', tls: false, timeout: 10000, message: {} };
  await assert.rejects(executeGrpc({ ...common, method: 'WatchMany' }), /limited to 10000 response messages/);
  await assert.rejects(executeGrpc({ ...common, method: 'WatchLarge' }), /stream responses exceed 10 MiB/);
});
