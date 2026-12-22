const { normalizeStoreImports } = require('./import-metadata.cjs');
const { normalizeHeaderPreset } = require('./header-presets.cjs');
const { randomBytes, scrypt: scryptCallback, createCipheriv, createDecipheriv } = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(scryptCallback);
const FORMAT = 'postgirl-backup';
// The legacy producer tag is authenticated verbatim, including its namespace.
const LEGACY_FORMAT = /^[a-z][a-z0-9]{0,39}-local-backup$/;
const VERSION = 1;
const ALGORITHM = 'aes-256-gcm';
const KDF = 'scrypt';
const KDF_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1 });
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MAXMEM_BYTES = 64 * 1024 * 1024;
const MIN_PASSPHRASE_BYTES = 12;
const MAX_PASSPHRASE_BYTES = 1024;
const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
const MAX_BACKUP_ENVELOPE_BYTES = 48 * 1024 * 1024;
const MAX_CIPHERTEXT_BASE64_LENGTH = Math.ceil(MAX_BACKUP_BYTES / 3) * 4;
const REQUIRED_ARRAYS = [
  'workspaces', 'collections', 'flows', 'mcpServers', 'apiSpecs',
  'environments', 'history', 'performanceRuns'
];
const ENVELOPE_KEYS = [
  'format', 'version', 'algorithm', 'kdf', 'kdfParams', 'salt', 'iv', 'tag', 'ciphertext'
].sort();
const KDF_PARAM_KEYS = ['N', 'p', 'r'];
function authenticatedHeader(format) {
  return Buffer.from(`${format}\0${VERSION}\0${ALGORITHM}\0${KDF}\0${KDF_PARAMS.N}\0${KDF_PARAMS.r}\0${KDF_PARAMS.p}`);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string') throw new TypeError('Backup passphrase must be a string.');
  const bytes = Buffer.byteLength(passphrase, 'utf8');
  if (bytes < MIN_PASSPHRASE_BYTES || bytes > MAX_PASSPHRASE_BYTES) {
    throw new RangeError(`Backup passphrase must be between ${MIN_PASSPHRASE_BYTES} and ${MAX_PASSPHRASE_BYTES} UTF-8 bytes.`);
  }
  return Buffer.from(passphrase, 'utf8');
}

function validateStoreStructure(state) {
  if (!isPlainObject(state) || state.schemaVersion !== 2) {
    throw new TypeError('Backup data must be a schema-v2 store object.');
  }
  if (REQUIRED_ARRAYS.some((key) => !Array.isArray(state[key]))) {
    throw new TypeError('Schema-v2 store is missing one or more required arrays.');
  }
  if (state.globals !== undefined && !Array.isArray(state.globals)) throw new TypeError('Schema-v2 store globals must be an array.');
  if (!isPlainObject(state.settings)) throw new TypeError('Schema-v2 store settings must be an object.');
  if (typeof state.activeWorkspaceId !== 'string' || !state.activeWorkspaceId) {
    throw new TypeError('Schema-v2 store must have an active workspace ID.');
  }
  if (state.activeEnvironmentId !== null && typeof state.activeEnvironmentId !== 'string') {
    throw new TypeError('Schema-v2 store active environment ID must be a string or null.');
  }
  for (const key of REQUIRED_ARRAYS) {
    if (state[key].some((record) => !isPlainObject(record))) {
      throw new TypeError(`Schema-v2 store ${key} must contain objects only.`);
    }
  }
  if ((state.globals || []).some((record) => !isPlainObject(record))) {
    throw new TypeError('Schema-v2 store globals must contain objects only.');
  }
}

function validateWorkspaceExtras(state, workspaceIds) {
  if (state.editorSessions !== undefined && (!Array.isArray(state.editorSessions) || state.editorSessions.some((session) =>
    !isPlainObject(session) || !workspaceIds.has(session.workspaceId) || !Array.isArray(session.tabs) || session.tabs.length > 100
    || session.tabs.some((tab) => !isPlainObject(tab) || typeof tab.collectionId !== 'string' || typeof tab.requestId !== 'string')))) {
    throw new TypeError('Invalid editor session.');
  }
  if (state.headerPresets !== undefined) {
    if (!Array.isArray(state.headerPresets)) throw new TypeError('Invalid header preset list.');
    for (const preset of state.headerPresets) {
      if (!isPlainObject(preset) || typeof preset.id !== 'string' || !workspaceIds.has(preset.workspaceId)) throw new TypeError('Invalid header preset.');
      normalizeHeaderPreset(preset);
    }
  }
  if (state.runnerRuns !== undefined && (!Array.isArray(state.runnerRuns) || state.runnerRuns.some((run) =>
    !isPlainObject(run) || !workspaceIds.has(run.workspaceId) || typeof run.id !== 'string'
    || typeof run.collectionId !== 'string' || !isPlainObject(run.tests) || !isPlainObject(run.statuses)))) {
    throw new TypeError('Invalid Runner history.');
  }
}

function validateStoreState(state) {
  validateStoreStructure(state);
  const workspaceIds = new Set(state.workspaces.map((item) => item.id));
  validateWorkspaceExtras(state, workspaceIds);
  if (!workspaceIds.has(state.activeWorkspaceId)) throw new TypeError('Active workspace ID does not exist in the store.');
  if (state.activeEnvironmentId && !state.environments.some((item) => item.id === state.activeEnvironmentId)) {
    throw new TypeError('Active environment ID does not exist in the store.');
  }
  if (state.workspaces.some((item) => typeof item.id !== 'string' || !item.id || typeof item.name !== 'string')) {
    throw new TypeError('Schema-v2 workspaces require string IDs and names.');
  }
  if (state.collections.some((item) => typeof item.id !== 'string' || !Array.isArray(item.items))) {
    throw new TypeError('Schema-v2 collections require string IDs and item arrays.');
  }
  if (state.flows.some((item) => typeof item.id !== 'string' || !Array.isArray(item.steps))) {
    throw new TypeError('Schema-v2 flows require string IDs and step arrays.');
  }
  if (state.environments.some((item) => typeof item.id !== 'string' || !Array.isArray(item.values))) {
    throw new TypeError('Schema-v2 environments require string IDs and value arrays.');
  }
  if ((state.globals || []).some((item) => typeof item.id !== 'string' || !Array.isArray(item.values)
    || typeof item.workspaceId !== 'string' || !workspaceIds.has(item.workspaceId))) {
    throw new TypeError('Schema-v2 globals require string IDs, workspace IDs and value arrays.');
  }
}

function decodeBase64(value, field, expectedLength) {
  if (typeof value !== 'string' || !value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new TypeError(`Backup ${field} must be canonical base64.`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value || (expectedLength !== undefined && decoded.length !== expectedLength)) {
    throw new TypeError(`Backup ${field} has an invalid length or encoding.`);
  }
  return decoded;
}

function validateEnvelope(envelope) {
  if (!isPlainObject(envelope) || Object.keys(envelope).sort().join('\0') !== ENVELOPE_KEYS.join('\0')) {
    throw new TypeError('Backup envelope has an invalid shape.');
  }
  const supported = envelope.format === FORMAT || (typeof envelope.format === 'string' && LEGACY_FORMAT.test(envelope.format));
  if (!supported || envelope.version !== VERSION || envelope.algorithm !== ALGORITHM || envelope.kdf !== KDF) {
    throw new TypeError('Unsupported backup format, version, algorithm, or KDF.');
  }
  if (!isPlainObject(envelope.kdfParams)
    || Object.keys(envelope.kdfParams).sort().join('\0') !== KDF_PARAM_KEYS.join('\0')
    || envelope.kdfParams.N !== KDF_PARAMS.N || envelope.kdfParams.r !== KDF_PARAMS.r || envelope.kdfParams.p !== KDF_PARAMS.p) {
    throw new TypeError('Backup KDF parameters are unsupported.');
  }
  if (typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length === 0
    || envelope.ciphertext.length > MAX_CIPHERTEXT_BASE64_LENGTH) {
    throw new RangeError(`Backup ciphertext must not exceed ${MAX_BACKUP_BYTES} bytes.`);
  }
  return {
    salt: decodeBase64(envelope.salt, 'salt', SALT_BYTES),
    iv: decodeBase64(envelope.iv, 'IV', IV_BYTES),
    tag: decodeBase64(envelope.tag, 'authentication tag', TAG_BYTES),
    ciphertext: decodeBase64(envelope.ciphertext, 'ciphertext')
  };
}

async function createBackup(state, passphrase) {
  const passphraseBytes = validatePassphrase(passphrase);
  validateStoreState(state);
  let serialized;
  try { serialized = JSON.stringify(state); }
  catch (error) { throw new TypeError(`Store data cannot be serialized: ${error.message}`, { cause: error }); }
  if (typeof serialized !== 'string') throw new TypeError('Store data cannot be serialized as JSON.');
  const plaintext = Buffer.from(serialized, 'utf8');
  if (plaintext.length > MAX_BACKUP_BYTES) throw new RangeError(`Store data exceeds the ${MAX_BACKUP_BYTES}-byte backup limit.`);

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await scrypt(passphraseBytes, salt, KEY_BYTES, { N: KDF_PARAMS.N, r: KDF_PARAMS.r, p: KDF_PARAMS.p, maxmem: MAXMEM_BYTES });
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(authenticatedHeader(FORMAT));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    format: FORMAT,
    version: VERSION,
    algorithm: ALGORITHM,
    kdf: KDF,
    kdfParams: { ...KDF_PARAMS },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  };
}

async function readBackup(envelope, passphrase) {
  const passphraseBytes = validatePassphrase(passphrase);
  let encodedEnvelope;
  try { encodedEnvelope = JSON.stringify(envelope); }
  catch { throw new TypeError('Backup envelope cannot be serialized as JSON.'); }
  if (typeof encodedEnvelope !== 'string' || Buffer.byteLength(encodedEnvelope, 'utf8') > MAX_BACKUP_ENVELOPE_BYTES) {
    throw new RangeError(`Backup envelope exceeds the ${MAX_BACKUP_ENVELOPE_BYTES}-byte limit.`);
  }
  const { salt, iv, tag, ciphertext } = validateEnvelope(envelope);
  if (ciphertext.length > MAX_BACKUP_BYTES) throw new RangeError(`Backup ciphertext must not exceed ${MAX_BACKUP_BYTES} bytes.`);
  const key = await scrypt(passphraseBytes, salt, KEY_BYTES, { N: KDF_PARAMS.N, r: KDF_PARAMS.r, p: KDF_PARAMS.p, maxmem: MAXMEM_BYTES });
  let plaintext;
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(authenticatedHeader(envelope.format));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Backup authentication failed: passphrase is incorrect or data was modified.');
  }
  let state;
  try { state = JSON.parse(plaintext.toString('utf8')); }
  catch { throw new TypeError('Authenticated backup payload is not valid JSON.'); }
  validateStoreState(state);
  return normalizeStoreImports(state);
}

module.exports = { createBackup, readBackup, MAX_BACKUP_BYTES, MAX_BACKUP_ENVELOPE_BYTES };
