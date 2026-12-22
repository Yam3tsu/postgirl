const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const lowerFirst = (value) => value ? value[0].toLowerCase() + value.slice(1) : value;
const MAX_PROTO_BYTES = 1024 * 1024;
const MAX_PROTO_FILES = 32;
const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const MAX_STREAM_MESSAGES = 1000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_MESSAGES = 10000;

function validateGrpcInput(input) {
  const target = String(input.target || '').replace(/^grpcs?:\/\//i, '');
  if (!target || !input.proto || !input.service || !input.method) throw new Error('Target, proto, service and method are required.');
  const proto = String(input.proto);
  if (Buffer.byteLength(proto, 'utf8') > MAX_PROTO_BYTES) throw new Error('Protocol definition exceeds 1 MiB.');
  return { proto, target };
}

function loadService(protoFile, directory, input) {
  const definition = protoLoader.loadSync(protoFile, {
    keepCase: true, longs: String, enums: String, defaults: true, oneofs: true, includeDirs: [directory]
  });
  const root = grpc.loadPackageDefinition(definition);
  const Service = String(input.service).split('.').filter(Boolean).reduce((value, key) => value?.[key], root);
  if (typeof Service !== 'function') throw new Error(`Service not found in proto: ${input.service}`);
  return Service;
}

async function executeGrpc(input) {
  const { proto, target } = validateGrpcInput(input);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'postgirl-proto-'));
  const protoFile = path.join(directory, 'request.proto');
  let client;
  try {
    await fs.writeFile(protoFile, String(input.proto), { mode: 0o600 });
    await writeProtoDependencies(directory, input.protoFiles, Buffer.byteLength(proto, 'utf8'));
    const Service = loadService(protoFile, directory, input);
    const credentials = input.tls === false ? grpc.credentials.createInsecure() : grpc.credentials.createSsl();
    client = new Service(target, credentials, { 'grpc.max_receive_message_length': MAX_RESPONSE_BYTES + 1024 * 1024 });
    const methodName = lowerFirst(String(input.method));
    const methodFunction = client[methodName];
    if (typeof methodFunction !== 'function') throw new Error(`RPC method not found: ${input.method}`);
    const requestStream = methodFunction.requestStream === true;
    const responseStream = methodFunction.responseStream === true;
    const rpc = methodFunction.bind(client);
    const metadata = new grpc.Metadata();
    for (const [key, value] of Object.entries(input.metadata || {})) metadata.set(key.toLowerCase(), String(value));
    const timeoutMs = Math.min(Math.max(Number(input.timeout) || 30000, 1000), 120000);
    const started = performance.now();
    const deadline = new Date(Date.now() + timeoutMs);
    const mode = requestStream ? (responseStream ? 'bidirectional' : 'client_streaming')
      : responseStream ? 'server_streaming' : 'unary';
    const messages = getRequestMessages(input, requestStream);
    if (Buffer.byteLength(JSON.stringify(messages), 'utf8') > MAX_MESSAGE_BYTES) throw new Error('gRPC request messages exceed 10 MiB.');
    let result;
    if (mode === 'unary') {
      const response = await new Promise((resolve, reject) => {
        rpc(messages[0], metadata, { deadline }, (error, message) => error ? reject(error) : resolve(message));
      });
      result = { response };
    } else if (mode === 'server_streaming') {
      const call = rpc(messages[0], metadata, { deadline });
      result = { responses: await collectStream(call) };
    } else if (mode === 'client_streaming') {
      const response = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          if (error) reject(error); else resolve(value);
        };
        const call = rpc(metadata, { deadline }, (error, message) => finish(error, message));
        call.on('error', (error) => finish(error));
        try { for (const message of messages) call.write(message); call.end(); }
        catch (error) { call.cancel(); finish(error); }
      });
      result = { response };
    } else {
      const call = rpc(metadata, { deadline });
      const collected = collectStream(call);
      try { for (const message of messages) call.write(message); call.end(); }
      catch (error) { call.cancel(); throw error; }
      result = { responses: await collected };
    }
    return { ...result, streamMode: mode, responseTime: Math.round(performance.now() - started), target, service: input.service, method: input.method };
  } finally {
    try { client?.close(); } catch {}
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function writeProtoDependencies(directory, protoFiles, sourceBytes) {
  if (protoFiles === undefined) return;
  if (!Array.isArray(protoFiles) || protoFiles.length > MAX_PROTO_FILES) {
    throw new Error(`gRPC supports at most ${MAX_PROTO_FILES} imported proto files.`);
  }
  let totalBytes = sourceBytes;
  const seen = new Set();
  for (const file of protoFiles) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') throw new Error('Each imported proto file needs a relative path and text content.');
    const rawPath = file.path.replace(/\\/g, '/');
    const parts = rawPath.split('/');
    if (!rawPath || rawPath.startsWith('/') || path.win32.isAbsolute(file.path)
      || parts.some((part) => !part || part === '.' || part === '..' || part.endsWith('.')
        || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part) || !/^[A-Za-z0-9_.-]+$/.test(part))
      || !/\.proto$/i.test(rawPath) || rawPath.length > 240 || rawPath.toLowerCase() === 'request.proto') {
      throw new Error(`Imported proto path is not a safe relative .proto path: ${file.path}`);
    }
    const normalized = parts.join('/');
    const key = normalized.toLowerCase();
    if (seen.has(key)) throw new Error(`Imported proto path is duplicated: ${normalized}`);
    seen.add(key);
    totalBytes += Buffer.byteLength(file.content, 'utf8');
    if (totalBytes > MAX_PROTO_BYTES) throw new Error('Protocol definitions exceed 1 MiB total.');
    const destination = path.join(directory, ...parts);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, file.content, { mode: 0o600, flag: 'wx' });
  }
}

function getRequestMessages(input, requestStream) {
  const message = input.messages === undefined ? input.message : input.messages;
  if (requestStream) {
    const messages = Array.isArray(message) ? message : [message ?? {}];
    if (messages.length > MAX_STREAM_MESSAGES) throw new Error(`gRPC streams are limited to ${MAX_STREAM_MESSAGES} request messages.`);
    if (messages.some((value) => !value || typeof value !== 'object' || Array.isArray(value))) {
      throw new Error('Every gRPC stream message must be a JSON object.');
    }
    return messages;
  }
  if (message === undefined || message === null) return [{}];
  if (Array.isArray(message) || !message || typeof message !== 'object') {
    throw new Error('This RPC expects one JSON object request message.');
  }
  return [message];
}

function collectStream(call) {
  return new Promise((resolve, reject) => {
    const messages = [];
    let size = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve(value);
    };
    call.on('data', (message) => {
      if (settled) return;
      if (messages.length >= MAX_RESPONSE_MESSAGES) {
        call.cancel(); finish(new Error(`gRPC streams are limited to ${MAX_RESPONSE_MESSAGES} response messages.`)); return;
      }
      let bytes;
      try { bytes = Buffer.byteLength(JSON.stringify(message), 'utf8'); }
      catch (error) { call.cancel(); finish(new Error(`Could not serialize gRPC response: ${error.message}`)); return; }
      size += bytes;
      if (size > MAX_RESPONSE_BYTES) {
        call.cancel(); finish(new Error('gRPC stream responses exceed 10 MiB.')); return;
      }
      messages.push(message);
    });
    call.once('error', (error) => finish(error));
    call.once('end', () => finish(null, messages));
  });
}

module.exports = { executeGrpc };
