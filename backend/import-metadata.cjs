// Early stores used a producer prefix for collection import metadata. Infer
// it from a saved source, and only migrate flags belonging to that source.
const flags = ['AuthInherited', 'AuthUnsupported', 'AuthChanged', 'BodyUnsupported', 'BodyChanged'];

function migrateImportFlags(record, prefix) {
  for (const suffix of flags) {
    if (typeof record[prefix + suffix] !== 'boolean') continue;
    if (Object.hasOwn(record, 'import' + suffix)) throw new Error('Ambiguous collection import metadata.');
    record['import' + suffix] = record[prefix + suffix];
    delete record[prefix + suffix];
  }
}

function normalizeImportFields(record, folder = Array.isArray(record?.item)) {
  if (!record || typeof record !== 'object') return;
  for (const key of Object.keys(record)) {
    const prefix = /^([a-z][a-z0-9]*)Source(?:Encrypted)?$/.exec(key)?.[1];
    if (!prefix || prefix === 'import') continue;
    const value = record[key];
    const encrypted = key.endsWith('Encrypted');
    const source = value && typeof value === 'object' && !Array.isArray(value)
      && (value.info && value.collection || Object.hasOwn(value, 'request') || folder);
    if (encrypted ? typeof value !== 'string' : !source) continue;
    if (Object.hasOwn(record, 'importSource') || Object.hasOwn(record, 'importSourceEncrypted')) {
      throw new Error('Ambiguous collection import metadata.');
    }
    record[encrypted ? 'importSourceEncrypted' : 'importSource'] = value;
    delete record[key];
    migrateImportFlags(record, prefix);
  }
}

function normalizeStoreImports(state) {
  const stack = [...(state.collections || [])];
  for (const entry of state.history || []) if (entry?.request) stack.push(entry.request);
  while (stack.length) {
    const record = stack.pop();
    normalizeImportFields(record);
    const children = record?.items || record?.item;
    if (Array.isArray(children)) for (const child of children) stack.push(child);
  }
  return state;
}

module.exports = { normalizeImportFields, normalizeStoreImports };
