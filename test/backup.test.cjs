const test = require('node:test');
const assert = require('node:assert/strict');
const { scrypt: scryptCallback, createCipheriv } = require('node:crypto');
const { promisify } = require('node:util');
const { createBackup, readBackup, MAX_BACKUP_BYTES, MAX_BACKUP_ENVELOPE_BYTES } = require('../backend/backup.cjs');

const scrypt = promisify(scryptCallback);
const passphrase = 'test backup passphrase';
const KDF_PARAMS = { N: 32768, r: 8, p: 1 };
const AAD = Buffer.from(['desktop-local-backup', '1', 'aes-256-gcm', 'scrypt', '32768', '8', '1'].join('\0'));

function validStore() {
  const workspaceId = 'workspace-1';
  return {
    schemaVersion: 2,
    workspaces: [{ id: workspaceId, name: 'Workspace', createdAt: '2025-01-01T00:00:00.000Z' }],
    activeWorkspaceId: workspaceId,
    collections: [{ id: 'collection-1', name: 'Collection', workspaceId, items: [] }],
    flows: [{ id: 'flow-1', name: 'Flow', workspaceId, steps: [] }],
    mcpServers: [],
    apiSpecs: [],
    globals: [{ id: 'globals-1', workspaceId, values: [{ key: 'g', value: 'value' }] }],
    environments: [{ id: 'environment-1', name: 'No Environment', builtIn: true, values: [] }],
    activeEnvironmentId: null,
    history: [],
    performanceRuns: [],
    settings: { theme: 'dark' }
  };
}

async function authenticatedEnvelope(payload, secret = passphrase) {
  const salt = Buffer.alloc(16, 7);
  const iv = Buffer.alloc(12, 9);
  const key = await scrypt(Buffer.from(secret), salt, 32, { ...KDF_PARAMS, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(payload)), cipher.final()]);
  return {
    format: 'desktop-local-backup', version: 1, algorithm: 'aes-256-gcm', kdf: 'scrypt',
    kdfParams: { ...KDF_PARAMS }, salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64')
  };
}

test('backup encrypts schema-v2 state and restores it without exposing plaintext', async () => {
  const state = validStore();
  state.settings.privateNote = 'this value must stay encrypted';
  const envelope = await createBackup(state, passphrase);
  const serializedEnvelope = JSON.stringify(envelope);

  assert.equal(serializedEnvelope.includes('this value must stay encrypted'), false);
  assert.deepEqual(await readBackup(envelope, passphrase), state);
  assert.equal(envelope.format, 'postgirl-backup');
  assert.equal(envelope.version, 1);
  assert.deepEqual(envelope.kdfParams, KDF_PARAMS);
});

test('Postgirl can restore a previous backup and authenticates the original format name', async () => {
  const state = validStore();
  const previous = await authenticatedEnvelope(JSON.stringify(state));
  assert.deepEqual(await readBackup(previous, passphrase), state);
  await assert.rejects(readBackup({ ...previous, format: 'postgirl-backup' }, passphrase), /authentication failed/i);
});

test('backup remains compatible with earlier schema-v2 files that predate the Globals array', async () => {
  const state = validStore();
  delete state.globals;
  const restored = await readBackup(await createBackup(state, passphrase), passphrase);
  assert.equal(Object.hasOwn(restored, 'globals'), false);
});

test('backup rejects an incorrect passphrase and authenticated-data tampering', async () => {
  const envelope = await createBackup(validStore(), passphrase);
  await assert.rejects(readBackup(envelope, 'a different backup passphrase'), /authentication failed/i);

  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext[0] === 'A' ? 'B' : 'A'}${envelope.ciphertext.slice(1)}` };
  await assert.rejects(readBackup(tampered, passphrase), /authentication failed/i);
});

test('backup validates schema-v2 data on creation and after authenticated decryption', async () => {
  await assert.rejects(createBackup({ ...validStore(), schemaVersion: 1 }, passphrase), /schema-v2/i);
  await assert.rejects(createBackup({ ...validStore(), collections: {} }, passphrase), /required arrays/i);

  const invalidPayload = await authenticatedEnvelope(JSON.stringify({ schemaVersion: 1 }));
  await assert.rejects(readBackup(invalidPayload, passphrase), /schema-v2/i);
});

test('backup enforces passphrase, plaintext, envelope and KDF bounds', async () => {
  const state = validStore();
  await assert.rejects(createBackup(state, 'short'), /12 and 1024 UTF-8 bytes/i);
  await assert.rejects(createBackup(state, 'x'.repeat(1025)), /12 and 1024 UTF-8 bytes/i);

  const oversizedState = validStore();
  oversizedState.settings.padding = 'x'.repeat(MAX_BACKUP_BYTES);
  await assert.rejects(createBackup(oversizedState, passphrase), /backup limit/i);

  assert.equal(MAX_BACKUP_ENVELOPE_BYTES, 48 * 1024 * 1024);
  await assert.rejects(readBackup({ padding: 'x'.repeat(MAX_BACKUP_ENVELOPE_BYTES) }, passphrase), /envelope.*limit/i);

  const envelope = await createBackup(state, passphrase);
  await assert.rejects(readBackup({ ...envelope, kdfParams: { N: 65536, r: 8, p: 1 } }, passphrase), /KDF parameters/i);
});

test('backup creation rejects malformed store records and invalid active selections', async () => {
  const malformed = [
    ['non-object store', null, /schema-v2/i],
    ['array store', [], /schema-v2/i],
    ['non-object settings', { settings: null }, /settings/i],
    ['array settings', { settings: [] }, /settings/i],
    ['missing active workspace', { activeWorkspaceId: '' }, /active workspace ID/i],
    ['non-string active workspace', { activeWorkspaceId: 7 }, /active workspace ID/i],
    ['non-string active environment', { activeEnvironmentId: 7 }, /active environment ID/i],
    ['primitive record', { history: [false] }, /objects only/i],
    ['unknown active workspace', { activeWorkspaceId: 'missing' }, /does not exist/i],
    ['unknown active environment', { activeEnvironmentId: 'missing' }, /does not exist/i],
    ['workspace without string id', { workspaces: [{ id: 'workspace-1', name: 'Workspace' }, { id: 2, name: 'Broken' }] }, /workspaces require/i],
    ['workspace without name', { workspaces: [{ id: 'workspace-1', name: 2 }] }, /workspaces require/i],
    ['collection without id', { collections: [{ items: [] }] }, /collections require/i],
    ['collection without items', { collections: [{ id: 'collection-1' }] }, /collections require/i],
    ['flow without steps', { flows: [{ id: 'flow-1' }] }, /flows require/i],
    ['environment without values', { environments: [{ id: 'environment-1' }] }, /environments require/i],
    ['globals are not an array', { globals: {} }, /globals must be an array/i],
    ['global record has no workspace values', { globals: [{ id: 'g', workspaceId: 'workspace-1' }] }, /globals require/i],
    ['global record references unknown workspace', { globals: [{ id: 'g', workspaceId: 'missing', values: [] }] }, /globals require/i]
  ];

  for (const [label, patch, message] of malformed) {
    const state = patch === null || Array.isArray(patch) ? patch : { ...validStore(), ...patch };
    await assert.rejects(createBackup(state, passphrase), message, label);
  }

  await assert.rejects(createBackup(validStore(), 12), /must be a string/i);
  await assert.rejects(createBackup(validStore(), 'é'.repeat(5)), /12 and 1024 UTF-8 bytes/i);
});

test('backup rejects malformed envelopes before key derivation', async () => {
  const good = await createBackup(validStore(), passphrase);
  const malformed = [
    ['null envelope', null, /invalid shape/i],
    ['array envelope', [], /invalid shape/i],
    ['missing envelope field', (({ tag, ...rest }) => rest)(good), /invalid shape/i],
    ['unexpected envelope field', { ...good, comment: 'x' }, /invalid shape/i],
    ['unsupported format', { ...good, format: 'other' }, /unsupported backup/i],
    ['unsupported version', { ...good, version: 2 }, /unsupported backup/i],
    ['unsupported cipher', { ...good, algorithm: 'aes-128-gcm' }, /unsupported backup/i],
    ['unsupported KDF', { ...good, kdf: 'pbkdf2' }, /unsupported backup/i],
    ['non-object KDF parameters', { ...good, kdfParams: null }, /KDF parameters/i],
    ['extra KDF parameter', { ...good, kdfParams: { ...good.kdfParams, extra: 1 } }, /KDF parameters/i],
    ['wrong scrypt r', { ...good, kdfParams: { ...good.kdfParams, r: 16 } }, /KDF parameters/i],
    ['wrong scrypt p', { ...good, kdfParams: { ...good.kdfParams, p: 2 } }, /KDF parameters/i],
    ['empty ciphertext', { ...good, ciphertext: '' }, /ciphertext/i],
    ['non-string ciphertext', { ...good, ciphertext: 3 }, /ciphertext/i],
    ['malformed salt base64', { ...good, salt: 'not base64!' }, /canonical base64/i],
    ['wrong salt length', { ...good, salt: Buffer.alloc(15).toString('base64') }, /invalid length/i],
    ['malformed IV base64', { ...good, iv: 'a' }, /canonical base64/i],
    ['wrong IV length', { ...good, iv: Buffer.alloc(11).toString('base64') }, /invalid length/i],
    ['malformed tag base64', { ...good, tag: '!!' }, /canonical base64/i],
    ['wrong tag length', { ...good, tag: Buffer.alloc(15).toString('base64') }, /invalid length/i],
    ['malformed ciphertext base64', { ...good, ciphertext: 'abc' }, /canonical base64/i]
  ];

  for (const [label, envelope, message] of malformed) {
    await assert.rejects(readBackup(envelope, passphrase), message, label);
  }
  await assert.rejects(readBackup(good, null), /must be a string/i);

  const oversizedCiphertext = { ...good, ciphertext: 'A'.repeat(Math.ceil(MAX_BACKUP_BYTES / 3) * 4 + 4) };
  await assert.rejects(readBackup(oversizedCiphertext, passphrase), /ciphertext.*must not exceed/i);
});

test('backup reports serialization failures and validates authenticated payload shape', async () => {
  const cyclic = validStore();
  cyclic.settings.self = cyclic;
  await assert.rejects(createBackup(cyclic, passphrase), /cannot be serialized/i);

  const undefinedPayload = validStore();
  undefinedPayload.toJSON = () => undefined;
  await assert.rejects(createBackup(undefinedPayload, passphrase), /cannot be serialized as JSON/i);

  const cyclicEnvelope = {};
  cyclicEnvelope.self = cyclicEnvelope;
  await assert.rejects(readBackup(cyclicEnvelope, passphrase), /envelope cannot be serialized/i);

  const undefinedEnvelope = { toJSON: () => undefined };
  await assert.rejects(readBackup(undefinedEnvelope, passphrase), /envelope exceeds/i);
  await assert.rejects(readBackup(await authenticatedEnvelope('not JSON'), passphrase), /not valid JSON/i);

  const malformedPayload = validStore();
  malformedPayload.collections[0].items = null;
  const authenticated = await authenticatedEnvelope(JSON.stringify(malformedPayload));
  await assert.rejects(readBackup(authenticated, passphrase), /collections require/i);
});

test('backup accepts older stores and validates portable Runner summaries', async () => {
  const state = validStore();
  state.runnerRuns = [{ id: 'run', collectionId: 'collection-1', workspaceId: 'workspace-1', statuses: { 200: 1 }, tests: { passed: 1, failed: 0, skipped: 0 } }];
  assert.deepEqual((await readBackup(await createBackup(state, passphrase), passphrase)).runnerRuns, state.runnerRuns);
  state.runnerRuns[0].workspaceId = 'unknown';
  await assert.rejects(createBackup(state, passphrase), /Invalid Runner history/);
});

test('backup accepts optional workspace tab references and rejects invalid session records', async () => {
  const state = validStore();
  const session = { workspaceId: state.activeWorkspaceId, tabs: [{ collectionId: 'collection-1', requestId: 'one' }], layout: 'split', activeIndex: 0 };
  state.editorSessions = [session];
  assert.deepEqual((await readBackup(await createBackup(state, passphrase), passphrase)).editorSessions, [session]);
  for (const invalid of [{}, [null], [{ ...session, workspaceId: 'unknown' }], [{ ...session, tabs: [{}] }]]) {
    await assert.rejects(createBackup({ ...state, editorSessions: invalid }, passphrase), /editor session/);
  }
});

test('restoring an earlier backup migrates request metadata after verifying its original format', async () => {
  const state = validStore();
  state.collections[0].items = [{ desktopSource: { request: { method: 'PUT' } }, desktopAuthInherited: true }];
  const envelope = await authenticatedEnvelope(JSON.stringify(state));
  const result = await readBackup(envelope, passphrase);
  assert.deepEqual(result.collections[0].items, [{ importSource: { request: { method: 'PUT' } }, importAuthInherited: true }]);
  await assert.rejects(readBackup({ ...envelope, format: 'postgirl-backup' }, passphrase), /authentication failed/);
});
