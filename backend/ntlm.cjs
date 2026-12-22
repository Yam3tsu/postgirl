'use strict';

const { createHmac, randomBytes } = require('node:crypto');

const SIGNATURE = Buffer.from('NTLMSSP\0', 'ascii');
const FLAGS = Object.freeze({
  UNICODE: 0x00000001,
  REQUEST_TARGET: 0x00000004,
  NTLM: 0x00000200,
  ALWAYS_SIGN: 0x00008000,
  EXTENDED_SESSION_SECURITY: 0x00080000,
  TARGET_INFO: 0x00800000,
  NEGOTIATE_128: 0x20000000,
  NEGOTIATE_56: 0x80000000
});
const TYPE1_FLAGS = (FLAGS.UNICODE | FLAGS.REQUEST_TARGET | FLAGS.NTLM | FLAGS.ALWAYS_SIGN |
  FLAGS.EXTENDED_SESSION_SECURITY | FLAGS.TARGET_INFO | FLAGS.NEGOTIATE_128 | FLAGS.NEGOTIATE_56) >>> 0;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_FIELD_BYTES = 16 * 1024;
const AV = Object.freeze({ EOL: 0, FLAGS: 6, TIMESTAMP: 7, CHANNEL_BINDINGS: 10 });

function md4(input) {
  const message = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const paddedLength = Math.ceil((message.length + 9) / 64) * 64;
  const bytes = Buffer.alloc(paddedLength);
  message.copy(bytes);
  bytes[message.length] = 0x80;
  bytes.writeBigUInt64LE(BigInt(message.length) * 8n, paddedLength - 8);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const rotl = (value, bits) => ((value << bits) | (value >>> (32 - bits))) >>> 0;
  const f = (x, y, z) => (x & y) | (~x & z);
  const g = (x, y, z) => (x & y) | (x & z) | (y & z);
  const h = (x, y, z) => x ^ y ^ z;
  const round = (fn, constant) => (a, b, c, d, word, shift) => rotl((a + fn(b, c, d) + word + constant) >>> 0, shift);
  const round1 = round(f, 0);
  const round2 = round(g, 0x5a827999);
  const round3 = round(h, 0x6ed9eba1);
  const indexes1 = Array.from({ length: 16 }, (_, index) => index);
  const indexes2 = Array.from({ length: 16 }, (_, index) => (index % 4) * 4 + Math.floor(index / 4));
  const indexes3 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
  const shifts1 = [3, 7, 11, 19], shifts2 = [3, 5, 9, 13], shifts3 = [3, 9, 11, 15];
  for (let offset = 0; offset < bytes.length; offset += 64) {
    const words = Array.from({ length: 16 }, (_, index) => bytes.readUInt32LE(offset + index * 4));
    let a = a0, b = b0, c = c0, d = d0;
    for (let index = 0; index < 16; index++) {
      const shift = shifts1[index % 4];
      if (index % 4 === 0) a = round1(a, b, c, d, words[indexes1[index]], shift);
      else if (index % 4 === 1) d = round1(d, a, b, c, words[indexes1[index]], shift);
      else if (index % 4 === 2) c = round1(c, d, a, b, words[indexes1[index]], shift);
      else b = round1(b, c, d, a, words[indexes1[index]], shift);
    }
    for (let index = 0; index < 16; index++) {
      const shift = shifts2[index % 4], word = words[indexes2[index]];
      if (index % 4 === 0) a = round2(a, b, c, d, word, shift);
      else if (index % 4 === 1) d = round2(d, a, b, c, word, shift);
      else if (index % 4 === 2) c = round2(c, d, a, b, word, shift);
      else b = round2(b, c, d, a, word, shift);
    }
    for (let index = 0; index < 16; index++) {
      const shift = shifts3[index % 4], word = words[indexes3[index]];
      if (index % 4 === 0) a = round3(a, b, c, d, word, shift);
      else if (index % 4 === 1) d = round3(d, a, b, c, word, shift);
      else if (index % 4 === 2) c = round3(c, d, a, b, word, shift);
      else b = round3(b, c, d, a, word, shift);
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const result = Buffer.alloc(16);
  result.writeUInt32LE(a0, 0); result.writeUInt32LE(b0, 4); result.writeUInt32LE(c0, 8); result.writeUInt32LE(d0, 12);
  return result;
}

function textBytes(value, name, { required = false } = {}) {
  const text = value == null ? '' : String(value);
  if (required && !text) throw new Error(`NTLM ${name} is required.`);
  if (text.includes('\0')) throw new Error(`NTLM ${name} must not contain a NUL byte.`);
  const result = Buffer.from(text, 'utf16le');
  if (result.length > MAX_FIELD_BYTES) throw new RangeError(`NTLM ${name} exceeds the 16 KiB limit.`);
  return result;
}

function messageBuffer(value, name) {
  let buffer;
  if (Buffer.isBuffer(value)) buffer = value;
  else if (value instanceof Uint8Array) buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  else if (typeof value === 'string') {
    const compact = value.replace(/^NTLM\s+/i, '').trim();
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) throw new Error(`NTLM ${name} must be a valid base64 token or byte buffer.`);
    buffer = Buffer.from(compact, 'base64');
  } else throw new TypeError(`NTLM ${name} must be a byte buffer or base64 token.`);
  if (buffer.length < 12 || buffer.length > MAX_MESSAGE_BYTES) throw new RangeError(`NTLM ${name} size is invalid.`);
  return buffer;
}

function securityBuffer(message, offset, name) {
  if (offset + 8 > message.length) throw new Error(`NTLM Type 2 ${name} security buffer is truncated.`);
  const length = message.readUInt16LE(offset);
  const allocated = message.readUInt16LE(offset + 2);
  const start = message.readUInt32LE(offset + 4);
  if (length > allocated || length > MAX_FIELD_BYTES || start > message.length || length > message.length - start) {
    throw new Error(`NTLM Type 2 ${name} security buffer is invalid.`);
  }
  return message.subarray(start, start + length);
}

function parseTargetInfo(bytes) {
  const pairs = [];
  let offset = 0;
  let terminated = false;
  while (offset + 4 <= bytes.length) {
    const id = bytes.readUInt16LE(offset), length = bytes.readUInt16LE(offset + 2);
    offset += 4;
    if (id === AV.EOL) {
      if (length !== 0) throw new Error('NTLM Type 2 target-info terminator has an invalid length.');
      terminated = true;
      break;
    }
    if (length > MAX_FIELD_BYTES || offset + length > bytes.length) throw new Error('NTLM Type 2 target-info attribute is truncated or too large.');
    pairs.push({ id, value: Buffer.from(bytes.subarray(offset, offset + length)) });
    offset += length;
    if (pairs.length > 128) throw new Error('NTLM Type 2 target-info has too many attributes.');
  }
  if (!terminated) throw new Error('NTLM Type 2 target-info is missing its terminator.');
  if (offset !== bytes.length && bytes.subarray(offset).some((byte) => byte !== 0)) throw new Error('NTLM Type 2 target-info has trailing data.');
  return pairs;
}

function parseType2Message(input) {
  const message = messageBuffer(input, 'Type 2 message');
  if (!message.subarray(0, 8).equals(SIGNATURE) || message.readUInt32LE(8) !== 2) throw new Error('NTLM Type 2 message signature or message type is invalid.');
  if (message.length < 32) throw new Error('NTLM Type 2 message is truncated.');
  const targetName = securityBuffer(message, 12, 'target-name');
  const flags = message.readUInt32LE(20);
  const serverChallenge = Buffer.from(message.subarray(24, 32));
  const targetInfo = message.length >= 48 ? securityBuffer(message, 40, 'target-info') : Buffer.from([0, 0, 0, 0]);
  const pairs = targetInfo.length ? parseTargetInfo(targetInfo) : [];
  if (!pairs.some((pair) => pair.id === AV.EOL)) pairs.push({ id: AV.EOL, value: Buffer.alloc(0) });
  const avFlags = pairs.find((pair) => pair.id === AV.FLAGS)?.value;
  if (avFlags && avFlags.length === 4 && (avFlags.readUInt32LE(0) & 0x00000002)) {
    throw new Error('NTLM server requires a MIC; this client does not negotiate MIC yet.');
  }
  const channelBindings = pairs.find((pair) => pair.id === AV.CHANNEL_BINDINGS)?.value;
  if (channelBindings && channelBindings.some((byte) => byte !== 0)) throw new Error('NTLM server requires TLS channel bindings; this client cannot provide them.');
  const timestampPair = pairs.find((pair) => pair.id === AV.TIMESTAMP)?.value;
  if (timestampPair && timestampPair.length !== 8) throw new Error('NTLM Type 2 timestamp attribute must be 8 bytes.');
  return {
    message: Buffer.from(message), flags, serverChallenge,
    targetName: Buffer.from(targetName),
    targetNameText: targetName.length % 2 === 0 ? targetName.toString('utf16le') : '',
    targetInfo: Buffer.from(targetInfo), targetInfoPairs: pairs,
    timestamp: timestampPair ? Buffer.from(timestampPair) : null
  };
}

function createType1Message({ domain = '', workstation = '' } = {}) {
  const domainBytes = textBytes(domain, 'domain');
  const workstationBytes = textBytes(workstation, 'workstation');
  let flags = TYPE1_FLAGS;
  if (domainBytes.length) flags |= 0x00001000;
  if (workstationBytes.length) flags |= 0x00002000;
  const payloadOffset = 32;
  const message = Buffer.alloc(payloadOffset + domainBytes.length + workstationBytes.length);
  SIGNATURE.copy(message, 0);
  message.writeUInt32LE(1, 8);
  message.writeUInt32LE(flags >>> 0, 12);
  let cursor = payloadOffset;
  const putSecurityBuffer = (offset, bytes) => {
    message.writeUInt16LE(bytes.length, offset);
    message.writeUInt16LE(bytes.length, offset + 2);
    message.writeUInt32LE(cursor, offset + 4);
    bytes.copy(message, cursor);
    cursor += bytes.length;
  };
  putSecurityBuffer(16, domainBytes);
  putSecurityBuffer(24, workstationBytes);
  return message;
}

function normalizeClientChallenge(value, random) {
  if (value == null) return random(8);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    if (bytes.length !== 8) throw new Error('NTLM client challenge must be exactly 8 bytes.');
    return bytes;
  }
  const hex = String(value);
  if (!/^[0-9a-f]{16}$/i.test(hex)) throw new Error('NTLM client challenge must be 16 hexadecimal characters.');
  return Buffer.from(hex, 'hex');
}

function normalizeTimestamp(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('NTLM timestamp Date is invalid.');
    return normalizeTimestamp(value.getTime());
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    if (bytes.length !== 8) throw new Error('NTLM timestamp buffer must be exactly 8 bytes.');
    return bytes;
  }
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffffffffffn) throw new RangeError('NTLM FILETIME is out of range.');
    const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const filetime = BigInt(Math.trunc(value)) * 10000n + 116444736000000000n;
    if (filetime < 0n || filetime > 0xffffffffffffffffn) throw new RangeError('NTLM timestamp is out of range.');
    const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(filetime); return bytes;
  }
  throw new TypeError('NTLM timestamp must be a Date, Unix-millisecond number, FILETIME bigint, or 8-byte buffer.');
}

function hmacMd5(key, value) {
  return createHmac('md5', key).update(value).digest();
}

function createType3Message({ type2, challenge, username, password, domain = '', workstation = '', clientChallenge, timestamp, random = randomBytes } = {}) {
  const parsed = type2 && type2.serverChallenge && Array.isArray(type2.targetInfoPairs)
    ? type2 : parseType2Message(type2 || challenge);
  const user = String(username ?? '');
  const pass = String(password ?? '');
  if (!user) throw new Error('NTLM username is required.');
  if (user.length > 256) throw new RangeError('NTLM username exceeds 256 characters.');
  if (pass.length > 4096) throw new RangeError('NTLM password exceeds 4096 characters.');
  const domainText = String(domain || '');
  const workstationText = String(workstation || '');
  const userBytes = textBytes(user, 'username', { required: true });
  const passwordBytes = textBytes(pass, 'password');
  const domainBytes = textBytes(domainText, 'domain');
  const workstationBytes = textBytes(workstationText, 'workstation');
  const randomBytesFn = (size) => {
    const bytes = random(size);
    if (!Buffer.isBuffer(bytes) || bytes.length !== size) throw new Error('NTLM random source returned an invalid byte sequence.');
    return bytes;
  };
  const clientNonce = normalizeClientChallenge(clientChallenge, randomBytesFn);
  const filetime = parsed.timestamp || normalizeTimestamp(timestamp) || normalizeTimestamp(Date.now());
  const ntHash = md4(passwordBytes);
  const responseKey = hmacMd5(ntHash, Buffer.concat([Buffer.from(user.toUpperCase(), 'utf16le'), Buffer.from(domainText, 'utf16le')]));
  const targetInfo = Buffer.concat(parsed.targetInfoPairs.map(({ id, value }) => {
    const header = Buffer.alloc(4); header.writeUInt16LE(id, 0); header.writeUInt16LE(value.length, 2); return Buffer.concat([header, value]);
  }));
  const blob = Buffer.concat([
    Buffer.from([1, 1, 0, 0]), Buffer.alloc(4), filetime, clientNonce, Buffer.alloc(4), targetInfo, Buffer.alloc(4)
  ]);
  const proof = hmacMd5(responseKey, Buffer.concat([parsed.serverChallenge, blob]));
  const ntResponse = Buffer.concat([proof, blob]);
  const lmProof = hmacMd5(responseKey, Buffer.concat([parsed.serverChallenge, clientNonce]));
  // MS-NLMP says to omit the LMv2 proof when the server supplies its timestamp.
  const lmResponse = parsed.timestamp ? Buffer.alloc(24) : Buffer.concat([lmProof, clientNonce]);
  let flags = (parsed.flags & TYPE1_FLAGS) >>> 0;
  flags |= FLAGS.UNICODE | FLAGS.NTLM | FLAGS.EXTENDED_SESSION_SECURITY;
  const fixedLength = 64;
  const payload = [domainBytes, userBytes, workstationBytes, lmResponse, ntResponse];
  const totalLength = fixedLength + payload.reduce((sum, part) => sum + part.length, 0);
  if (totalLength > MAX_MESSAGE_BYTES) throw new RangeError('NTLM Type 3 message exceeds the 64 KiB limit.');
  const message = Buffer.alloc(totalLength);
  SIGNATURE.copy(message, 0);
  message.writeUInt32LE(3, 8);
  let cursor = fixedLength;
  const putSecurityBuffer = (offset, bytes) => {
    message.writeUInt16LE(bytes.length, offset); message.writeUInt16LE(bytes.length, offset + 2); message.writeUInt32LE(cursor, offset + 4);
    bytes.copy(message, cursor); cursor += bytes.length;
  };
  putSecurityBuffer(12, lmResponse);
  putSecurityBuffer(20, ntResponse);
  putSecurityBuffer(28, domainBytes);
  putSecurityBuffer(36, userBytes);
  putSecurityBuffer(44, workstationBytes);
  message.writeUInt16LE(0, 52); message.writeUInt16LE(0, 54); message.writeUInt32LE(cursor, 56);
  message.writeUInt32LE(flags >>> 0, 60);
  return message;
}

function createType1Token(options) { return `NTLM ${createType1Message(options).toString('base64')}`; }
function createType3Token(options) { return `NTLM ${createType3Message(options).toString('base64')}`; }

module.exports = { FLAGS, md4, createType1Message, parseType2Message, createType3Message, createType1Token, createType3Token };
