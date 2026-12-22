const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');
const { interpolate } = require('./request.cjs');

const MAX_MESSAGES = 200;
const MAX_SEND_BYTES = 1024 * 1024;

function applyAuth(url, headers, auth, values) {
  if (!auth || auth.type === 'none') return url;
  const data = Object.fromEntries((auth.values || []).map((item) => [item.key, item.value]));
  const setHeader = (name, value) => {
    const existing = Object.keys(headers).find((key) => key.toLowerCase() === String(name).toLowerCase());
    headers[existing || name] = value;
  };
  if (auth.type === 'bearer' && data.token) setHeader('authorization', `Bearer ${interpolate(data.token, values)}`);
  if (auth.type === 'oauth2code' && data.accessToken) setHeader('authorization', `${data.tokenType || 'Bearer'} ${data.accessToken}`);
  if (auth.type === 'basic' && data.username != null) {
    const raw = `${interpolate(data.username, values)}:${interpolate(data.password || '', values)}`;
    setHeader('authorization', `Basic ${Buffer.from(raw).toString('base64')}`);
  }
  if (auth.type === 'apikey' && data.key) {
    const key = interpolate(data.key, values);
    const value = interpolate(data.value || '', values);
    if ((data.addTo || 'header') === 'query') {
      const target = new URL(url);
      target.searchParams.set(key, value);
      url = target.toString();
    } else setHeader(key, value);
  }
  return url;
}

function normalizeHeaders(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('WebSocket headers must be a JSON object.');
  const headers = {};
  for (const [name, rawValue] of Object.entries(input)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error('WebSocket header names must be valid HTTP tokens.');
    const value = String(rawValue ?? '');
    if (/[\r\n]/.test(value)) throw new Error(`WebSocket header ${name} contains an invalid newline.`);
    if (Buffer.byteLength(value) > 16 * 1024) throw new Error(`WebSocket header ${name} is too large.`);
    headers[name] = value;
  }
  if (Object.keys(headers).length > 100) throw new Error('WebSocket requests support at most 100 custom headers.');
  return headers;
}

function createWebSocketManager() {
  const connections = new Map();

  async function connect(input = {}) {
    let url;
    try { url = new URL(String(input.url || '')); }
    catch { throw new Error('WebSocket URL must be a valid ws:// or wss:// URL.'); }
    if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('WebSocket URL must start with ws:// or wss://.');
    const headers = normalizeHeaders(input.headers || {});
    const id = randomUUID();
    const client = new WebSocket(url.toString(), {
      headers,
      handshakeTimeout: 10000,
      perMessageDeflate: false
    });
    const connection = { id, client, url: url.toString(), status: 'connecting', messages: [], error: null };
    connections.set(id, connection);
    client.on('message', (data, isBinary) => {
      connection.messages.push({ data: data.toString('utf8'), binary: isBinary, receivedAt: new Date().toISOString() });
      if (connection.messages.length > MAX_MESSAGES) connection.messages.shift();
    });
    client.on('error', (error) => { connection.error = error.message; });
    client.on('close', (code, reason) => {
      connection.status = 'closed';
      connection.closeCode = code;
      connection.closeReason = reason.toString('utf8');
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('WebSocket connection timed out.')), 11000);
      const fail = (error) => {
        clearTimeout(timer);
        connections.delete(id);
        client.terminate();
        reject(error);
      };
      client.once('open', () => {
        clearTimeout(timer);
        client.removeListener('error', fail);
        connection.status = 'open';
        resolve();
      });
      client.once('error', fail);
    });
    return { id, url: connection.url, connected: true };
  }

  function get(id) { return connections.get(id) || null; }

  async function send(connection, value) {
    if (!connection || connection.status !== 'open' || connection.client.readyState !== WebSocket.OPEN) throw new Error('WebSocket is not connected.');
    const payload = String(value ?? '');
    if (Buffer.byteLength(payload) > MAX_SEND_BYTES) throw new Error('WebSocket messages are limited to 1 MiB.');
    await new Promise((resolve, reject) => connection.client.send(payload, (error) => error ? reject(error) : resolve()));
    return { ok: true };
  }

  function drain(connection) {
    if (!connection) throw new Error('WebSocket connection not found.');
    return { messages: connection.messages.splice(0, connection.messages.length), error: connection.error, status: connection.status, closeCode: connection.closeCode, closeReason: connection.closeReason };
  }

  function disconnect(connection) {
    if (!connection) return false;
    connections.delete(connection.id);
    try {
      if (connection.client.readyState === WebSocket.OPEN) connection.client.close(1000, 'Normal closure');
      else connection.client.terminate();
    } catch {}
    connection.status = 'closed';
    return true;
  }

  function closeAll() {
    for (const connection of connections.values()) {
      connections.delete(connection.id);
      connection.status = 'closed';
      try { connection.client.terminate(); } catch {}
    }
  }

  return { connections, connect, get, send, drain, disconnect, closeAll };
}

module.exports = { createWebSocketManager, normalizeHeaders, applyAuth, MAX_MESSAGES, MAX_SEND_BYTES };
