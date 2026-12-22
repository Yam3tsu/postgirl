const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { withBackend, api } = require('./helpers.cjs');
const { normalizeHeaderPreset } = require('../backend/header-presets.cjs');
const { Store } = require('../backend/store.cjs');

const preset = { name: 'JSON', headers: [
  { key: 'Accept', value: 'application/json', description: 'Preferred' },
  { key: 'X-Region', value: '{{region}}' },
  { key: 'X-Other', value: 'omit', disabled: true }
] };

test('preset rows retain order, descriptions, templates and disabled state and reject malformed input', () => {
  const clean = normalizeHeaderPreset(preset);
  assert.equal(clean.headers[0].description, 'Preferred');
  assert.equal(clean.headers[1].value, '{{region}}');
  assert.equal(clean.headers[2].enabled, false);
  assert.throws(() => normalizeHeaderPreset({ name: '  ' }), /names/);
  assert.throws(() => normalizeHeaderPreset({ name: 'P', headers: [] }), /200 header/);
  for (const row of [null, { key: 'A', value: {} }, { key: 'invalid name', value: 'x' }, { key: 'ok', value: 'x\ny' }]) {
    assert.throws(() => normalizeHeaderPreset({ name: 'P', headers: [row] }), /Invalid/);
  }
  assert.throws(() => normalizeHeaderPreset({ name: 'P', headers: Array(18).fill({ key: 'A', value: 'a'.repeat(16000) }) }), /256 KiB/);
});

test('header presets are workspace scoped and persist after CRUD, mixed dump import, backup and restore', async (t) => {
  const { backend, directory } = await withBackend(t);
  const post = (route, body) => api(backend.origin, '/api/' + route, { body });
  const state = () => api(backend.origin, '/api/state');
  const saved = await post('header-presets', preset);
  const url = '/api/header-presets/' + saved.id;
  assert.deepEqual((await state()).headerPresets, [{ id: saved.id, name: 'JSON', count: 3 }]);
  assert.deepEqual(await api(backend.origin, url), saved);
  await assert.rejects(post('header-presets', { ...preset, name: 'json' }), { status: 409 });
  await assert.rejects(post('header-presets', {}), { status: 400 });
  await assert.rejects(api(backend.origin, url, { method: 'PATCH' }), { status: 405 });
  await assert.rejects(post('header-presets', { name: 'Sensitive', headers: [{ key: 'Authorization', value: 'example' }] }), /secure storage/);
  assert.equal((await state()).headerPresets.length, 1);
  const dump = { version: 1, collections: [], headerPresets: [preset, { name: 'Invalid' }] };
  const preview = await post('import/data-backup/inspect', dump);
  assert.equal(preview.counts.headerPresets, 1);
  assert.equal(preview.unsupported[0].count, 1);
  assert.equal((await post('import/data-backup', dump)).imported.headerPresets, 1);
  const disk = await new Store(path.join(directory, 'local-store.json')).load();
  assert.equal(disk.headerPresets.length, 2);
  assert.equal(disk.headerPresets[1].name, 'JSON (Imported)');
  assert.equal(disk.headerPresets[1].headers[2].enabled, false);
  assert.notEqual(disk.headerPresets[1].id, saved.id);
  const updated = await api(backend.origin, url, { method: 'PUT', body: { ...preset, name: 'renamed' } });
  assert.equal(updated.name, 'renamed');
  await post('workspaces', { name: 'Other' });
  assert.deepEqual((await state()).headerPresets, []);
  await assert.rejects(api(backend.origin, url), { status: 404 });
  await assert.rejects(api(backend.origin, url, { method: 'DELETE' }), { status: 404 });
  await post('workspace/active', { workspaceId: saved.workspaceId });
  const passphrase = 'portable test settings';
  const backup = await post('backup/export', { passphrase });
  await api(backend.origin, url, { method: 'DELETE' });
  assert.equal((await state()).headerPresets.length, 1);
  await post('backup/import', { backup, passphrase });
  assert.equal((await api(backend.origin, url)).name, 'renamed');
});
