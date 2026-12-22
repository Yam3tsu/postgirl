const { isDeepStrictEqual: same } = require('node:util');

function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function variableList(rows) {
  return Array.isArray(rows) && rows.every(row => object(row) && typeof row.key === 'string')
    && new Set(rows.map(row => row.key)).size === rows.length;
}
function mergeVariableList({ base, local, remote, conflicts, path, side }) {
  const [before, ours, theirs] = [base ?? [], local, remote].map(rows => new Map(rows.map(row => [row.key, row])));
  const values = [];
  for (const key of new Set([...ours.keys(), ...theirs.keys()])) {
    const merged = mergeRecord(before.get(key), ours.get(key), theirs.get(key), conflicts, [...path, key], side);
    if (merged !== undefined) values.push(merged);
  }
  return values;
}

function mergeObject({ local, remote, base, conflicts, path, side }) {
  const result = {};
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const field = mergeRecord(base?.[key], local[key], remote[key], conflicts, [...path, key], side);
    if (field !== undefined) result[key] = field;
  }
  return result;
}

function mergeRecord(base, local, remote, conflicts, path, side) {
  if (same(local, remote) || same(remote, base)) return local;
  if (same(local, base)) return remote;
  if (path.at(-1) === 'updatedAt' && [local, remote].every(value => typeof value === 'string')) {
    return local > remote ? local : remote;
  }
  if (path.length === 1 && path[0] === 'position' && Number.isInteger(local) && Number.isInteger(remote)) {
    return Math.min(local, remote);
  }
  // Variables have stable keys. Keep ordered, repeatable inputs such as
  // query parameters, multipart fields and script lines as whole values.
  if (['values', 'record.values', 'collection.variables'].includes(path.join('.'))
      && [base ?? [], local, remote].every(variableList)) {
    return mergeVariableList({ base, local, remote, conflicts, path, side });
  }
  if (object(local) && object(remote) && (base === undefined || object(base))) {
    return mergeObject({ local, remote, base, conflicts, path, side });
  }
  conflicts.push(path.join('.') || 'record');
  return side === 'remote' ? remote : local;
}

function parentLookup(paths, local, remote) {
  const folders = new Map();
  for (const file of paths) {
    const folder = local[file]?.folder || remote[file]?.folder;
    if (folder) folders.set(file.split('/')[1] + '/' + folder.id, file);
  }
  const parentOf = (file, doc) => {
    if (!doc?.request && !doc?.folder) return null;
    const slug = file.split('/')[1];
    return doc.parentId ? folders.get(slug + '/' + doc.parentId) : 'collections/' + slug + '/collection.json';
  };
  return parentOf;
}

function resolveParentDeletion({ base, file, ours, theirs, parentOf, row, local, remote, fields, side }) {
  if (!base[file] && (!ours || !theirs)) {
    for (let parent = parentOf(file, row); parent; parent = parentOf(parent, (ours ? local : remote)[parent])) {
      if (base[parent] && !(ours ? remote : local)[parent]) {
        fields.push('parent');
        row = side === 'remote' ? theirs : ours;
        break;
      }
    }
  }
  return row;
}

function recordConflict({ fields, side, ours, theirs, conflicts, file }) {
  if (fields.length && side !== 'local' && side !== 'remote') {
    const record = ours || theirs;
    const item = record.request || record.folder || record.collection || record.record || record;
    conflicts.push({ file, fields, name: item.name || item.url || file, kind: record.request ? 'request' : 'record',
      local: ours || null, remote: theirs || null });
  }
}

function mergeSnapshots(base, local, remote, choices = {}) {
  const merged = {};
  const conflicts = [];
  const paths = new Set([...Object.keys(local), ...Object.keys(remote)]);
  // Detect additions under a concurrently deleted parent as well as edits
  // to a deleted request. Parent references are independent of array order.
  const parentOf = parentLookup(paths, local, remote);
  for (const file of paths) {
    const ours = local[file], theirs = remote[file];
    const fields = [];
    const side = choices[file];
    let row = mergeRecord(base[file], ours, theirs, fields, [], side);
    row = resolveParentDeletion({ base, file, ours, theirs, parentOf, row, local, remote, fields, side });
    recordConflict({ fields, side, ours, theirs, conflicts, file });
    if (row !== undefined) merged[file] = row;
  }
  // Choosing to keep a request also keeps its containing folders.
  for (const file of Object.keys(merged)) {
    let parent = parentOf(file, merged[file]);
    while (parent && !merged[parent]) {
      merged[parent] = local[parent] || remote[parent];
      parent = parentOf(parent, merged[parent]);
    }
  }
  return { merged, conflicts };
}

module.exports = { mergeSnapshots };
