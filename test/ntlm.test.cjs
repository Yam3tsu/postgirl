'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FLAGS, md4, createType1Message, parseType2Message, createType3Message, createType1Token, createType3Token } = require('../backend/ntlm.cjs');

function makeType2({ challenge = '0123456789abcdef', targetInfo = Buffer.from('02000c0044006f006d00610069006e0001000c0053006500720076006500720000000000', 'hex') } = {}) {
  const message = Buffer.alloc(48 + targetInfo.length);
  Buffer.from('NTLMSSP\0', 'ascii').copy(message, 0);
  message.writeUInt32LE(2, 8);
  message.writeUInt16LE(0, 12); message.writeUInt16LE(0, 14); message.writeUInt32LE(48, 16);
  const flags = FLAGS.UNICODE | FLAGS.REQUEST_TARGET | FLAGS.NTLM | FLAGS.EXTENDED_SESSION_SECURITY | FLAGS.TARGET_INFO | FLAGS.NEGOTIATE_128;
  message.writeUInt32LE(flags >>> 0, 20);
  Buffer.from(challenge, 'hex').copy(message, 24);
  message.writeUInt16LE(targetInfo.length, 40); message.writeUInt16LE(targetInfo.length, 42); message.writeUInt32LE(48, 44);
  targetInfo.copy(message, 48);
  return message;
}

function readSecurityBuffer(message, offset) {
  const length = message.readUInt16LE(offset);
  const start = message.readUInt32LE(offset + 4);
  return message.subarray(start, start + length);
}

test('MD4 matches the RFC 1320 vectors without relying on the OpenSSL legacy provider', () => {
  const vectors = [
    ['', '31d6cfe0d16ae931b73c59d7e0c089c0'],
    ['a', 'bde52cb31de33e46245e05fbdbd6fb24'],
    ['abc', 'a448017aaf21d8525fc10ae87aa6729d'],
    ['message digest', 'd9130a8164549fe818874806e1c7014b']
  ];
  for (const [input, expected] of vectors) assert.equal(md4(Buffer.from(input)).toString('hex'), expected);
});

test('Type 1 message sets NTLMv2 negotiation flags and UTF-16 domain/workstation fields', () => {
  const message = createType1Message({ domain: 'DOMAIN', workstation: 'CLIENT' });
  assert.equal(message.subarray(0, 8).toString('ascii'), 'NTLMSSP\0');
  assert.equal(message.readUInt32LE(8), 1);
  assert.ok((message.readUInt32LE(12) & FLAGS.EXTENDED_SESSION_SECURITY) !== 0);
  assert.equal(readSecurityBuffer(message, 16).toString('utf16le'), 'DOMAIN');
  assert.equal(readSecurityBuffer(message, 24).toString('utf16le'), 'CLIENT');
  assert.match(createType1Token().split(' ')[1], /^[A-Za-z0-9+/]+=*$/);
  assert.throws(() => createType1Message({ domain: '\0bad' }), /NUL/);
});

test('Type 2 parsing extracts the server challenge and bounded AV pairs', () => {
  const parsed = parseType2Message(makeType2());
  assert.equal(parsed.flags & FLAGS.TARGET_INFO, FLAGS.TARGET_INFO);
  assert.equal(parsed.serverChallenge.toString('hex'), '0123456789abcdef');
  assert.equal(parsed.targetInfoPairs[0].id, 2);
  assert.equal(parsed.targetInfoPairs[0].value.toString('utf16le'), 'Domain');
  assert.equal(parsed.targetInfoPairs[1].value.toString('utf16le'), 'Server');
  assert.equal(parsed.targetInfoPairs.at(-1).id, 0);
  assert.throws(() => parseType2Message(Buffer.from('not an ntlm message')), /signature/);
  assert.throws(() => parseType2Message(Buffer.from('NTLMSSP\0\x03\0\0\0' + '0'.repeat(100))), /signature|message type/);
  const badTargetInfo = makeType2({ targetInfo: Buffer.from([1, 0, 8, 0, 1]) });
  assert.throws(() => parseType2Message(badTargetInfo), /truncated|terminator/);
});

test('Type 3 construction matches the published NTLMv2 response vector', () => {
  const targetInfo = Buffer.from('02000c0044004f004d00410049004e0001000c005300450052005600450052000400140064006f006d00610069006e002e0063006f006d00030022007300650072007600650072002e0064006f006d00610069006e002e0063006f006d0000000000', 'hex');
  const type2 = makeType2({ targetInfo });
  const message = createType3Message({
    type2,
    username: 'user', password: 'SecREt01', domain: 'DOMAIN', workstation: 'WORKSTATION',
    clientChallenge: 'ffffff0011223344', timestamp: 1055844000000
  });
  assert.equal(message.readUInt32LE(8), 3);
  assert.equal(readSecurityBuffer(message, 12).toString('hex'), 'd6e6152ea25d03b7c6ba6629c2d6aaf0ffffff0011223344');
  const ntResponse = readSecurityBuffer(message, 20);
  assert.equal(ntResponse.subarray(0, 16).toString('hex'), 'cbabbca713eb795d04c97abc01ee4983');
  assert.equal(ntResponse.toString('hex'), 'cbabbca713eb795d04c97abc01ee498301010000000000000090d336b734c301ffffff00112233440000000002000c0044004f004d00410049004e0001000c005300450052005600450052000400140064006f006d00610069006e002e0063006f006d00030022007300650072007600650072002e0064006f006d00610069006e002e0063006f006d000000000000000000');
  assert.equal(readSecurityBuffer(message, 28).toString('utf16le'), 'DOMAIN');
  assert.equal(readSecurityBuffer(message, 36).toString('utf16le'), 'user');
  assert.equal(readSecurityBuffer(message, 44).toString('utf16le'), 'WORKSTATION');
  assert.match(createType3Token({ type2, username: 'u', password: 'p', clientChallenge: '0000000000000000' }), /^NTLM [A-Za-z0-9+/]+=*$/);
});

test('Type 2 server timestamp is preserved and suppresses the LMv2 response', () => {
  const timestamp = Buffer.from('0090d336b734c301', 'hex');
  const targetInfo = Buffer.concat([Buffer.from([7, 0, 8, 0]), timestamp, Buffer.from([0, 0, 0, 0])]);
  const message = createType3Message({ type2: makeType2({ targetInfo }), username: 'user', password: 'pw', clientChallenge: '0102030405060708' });
  assert.deepEqual(readSecurityBuffer(message, 12), Buffer.alloc(24));
  const response = readSecurityBuffer(message, 20);
  assert.equal(response.subarray(24, 32).toString('hex'), timestamp.toString('hex'));
  assert.equal(parseType2Message(makeType2({ targetInfo })).timestamp.toString('hex'), timestamp.toString('hex'));
  assert.doesNotThrow(() => createType3Message({ type2: makeType2(), username: 'u', password: 'p', timestamp: new Date(0) }));
});

test('Type 3 rejects malformed or unsupported extended-protection challenges and oversized inputs', () => {
  const micInfo = Buffer.from('060004000200000000000000', 'hex');
  assert.throws(() => parseType2Message(makeType2({ targetInfo: micInfo })), /requires a MIC/);
  const cb = Buffer.from('0a001000' + '01'.repeat(16) + '00000000', 'hex');
  assert.throws(() => parseType2Message(makeType2({ targetInfo: cb })), /channel bindings/);
  assert.throws(() => createType3Message({ type2: makeType2(), username: '', password: 'p' }), /username is required/);
  assert.throws(() => createType3Message({ type2: makeType2(), username: 'u', password: 'p', clientChallenge: 'bad' }), /16 hexadecimal/);
  assert.throws(() => createType3Message({ type2: makeType2(), username: 'u', password: 'p', timestamp: -1n }), /out of range/);
});
