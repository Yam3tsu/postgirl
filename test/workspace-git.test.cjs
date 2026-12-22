const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createBackend } = require('../backend/server.cjs');
const { README } = require('../backend/workspace-format.cjs');
const { api, waitFor, makeTempDir } = require('./helpers.cjs');

async function repos(t) {
  const root = await makeTempDir('workspace-git-');
  const at = (...parts) => path.join(root, ...parts);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  }).trim();
  const instances = new Set();
  async function launch(label, workspaceSync = { automatic: false }) {
    const server = await createBackend({ dataPath: at(label + '.json'), workspaceSync });
    instances.add(server);
    const call = (route, body, method) => api(server.origin, '/api/' + route, { body, method });
    call.origin = server.origin;
    call.close = async () => { instances.delete(server); await server.close(); };
    call.action = async (mode, body = {}) => call('workspace-git/' + mode, { workspaceId: (await call('state')).activeWorkspaceId, ...body });
    call.save = (collectionId, values) => call('requests', { collectionId, request: {
      name: 'List', method: 'GET', url: 'https://example.test/items', ...values
    } });
    return call;
  }
  t.after(async () => {
    await Promise.all([...instances].map(server => server.close()));
    await fs.rm(root, { recursive: true, force: true });
  });
  git('init', '--bare', '--quiet', 'remote');
  return { git, at, launch };
}

test('share a local workspace, stay offline, connect later, add a clone and merge divergent requests without force pushing', async (t) => {
  const { at, launch, git } = await repos(t);
  const a = await launch('first'), b = await launch('second');
  const { id: collectionId } = await a('collections', { name: 'Catalog' });
  const { id } = await a.save(collectionId);
  const link = await a.action('share', { directory: at('local') });
  assert.equal(link.remote, '');
  assert.equal(await fs.readFile(at('local', 'README.md'), 'utf8'), README);
  assert.equal(git('-C', 'local', 'status', '--porcelain'), '');
  await a('environments', { name: 'Staging' });
  const saved = await a.action('sync');
  assert.notEqual(saved.head, link.head);
  await a.action('remote', { remote: at('remote') });
  git('clone', '--quiet', 'remote', 'clone');
  const imported = await b.action('import', { directory: at('clone') });
  assert.equal(imported.head, saved.head);
  assert.equal((await b('state')).collections[0].items[0].id, id);
  assert.equal((await b('state')).environments[1].name, 'Staging');
  await assert.rejects(b.action('import', { directory: at('clone') }), /already/);
  await a.save(collectionId, { id, method: 'PATCH' });
  await b.save(collectionId, { id, body: 'hello' });
  await a.action('sync');
  const merged = await b.action('sync');
  assert.equal(merged.error, '');
  assert.equal(merged.conflictCount, 0);
  assert.equal(git('-C', 'clone', 'show', '-s', '--format=%P', 'HEAD').split(' ').length, 2);
  assert.equal((await a.action('sync')).head, merged.head);
  const item = (await a('state')).collections[0].items[0];
  assert.equal(item.method, 'PATCH');
  assert.equal(item.body, 'hello');
  assert.equal((await a('state')).gitWorkspaces, undefined);
  await b.action('remote', { remote: '' });
  assert.equal(git('-C', 'clone', 'remote'), '');
  await b.save(collectionId, { ...item, name: 'Only local' });
  await b.action('sync');
  assert.equal(git('-C', 'remote', 'rev-parse', 'HEAD'), merged.head);
  await b.action('remote', { remote: at('remote') });
  await a.action('sync');
  assert.equal((await a('state')).collections[0].items[0].name, 'Only local');
});

test('conflicts survive a restart and stale decisions never overwrite newer changes', async (t) => {
  const { at, launch, git } = await repos(t);
  const a = await launch('alice');
  let b = await launch('bob');
  const { id: cid } = await a('collections', { name: 'Items' });
  const { id } = await a.save(cid);
  await a.action('share', { directory: at('alice'), remote: at('remote') });
  git('clone', '--quiet', 'remote', 'bob');
  await b.action('import', { directory: at('bob') });
  await a.save(cid, { id, body: 'red' }); await b.save(cid, { id, body: 'green' });
  const incoming = await a.action('sync');
  const conflict = await b.action('sync');
  const file = conflict.conflicts[0].file;
  assert.equal(conflict.conflictCount, 1);
  assert.equal(conflict.conflicts[0].local.request.body, 'green');
  assert.equal(conflict.conflicts[0].remote.request.body, 'red');
  assert.equal(git('-C', 'remote', 'rev-parse', 'HEAD'), incoming.head);
  assert.equal(git('-C', 'bob', 'status', '--porcelain'), '');
  assert.equal((await b('workspace-git')).conflicts, undefined);
  await b.close();
  b = await launch('bob');
  assert.equal((await b.action('sync')).token, conflict.token);
  await a.save(cid, { id, body: 'blue' }); await a.action('sync');
  await assert.rejects(b.action('resolve', { token: conflict.token, choices: { [file]: 'local' } }), /changed/);
  const current = await b('workspace-git?details=1');
  assert.equal(current.conflicts[0].remote.request.body, 'blue');
  await assert.rejects(b.action('resolve', { token: current.token }), /each conflict/);
  const resolved = await b.action('resolve', { token: current.token, choices: { [file]: 'remote' } });
  assert.equal(resolved.conflictCount, 0);
  assert.equal((await b('state')).collections[0].items[0].body, 'blue');
  assert.equal((await a.action('sync')).head, resolved.head);
});

test('invalid clones, non-workspace origins and externally edited files are refused without changing their contents', async (t) => {
  const { at, launch, git } = await repos(t);
  const a = await launch('client');
  git('init', '--quiet', 'other');
  await fs.writeFile(at('other', 'README.md'), '# My project\n');
  git('-C', 'other', 'add', '.'); git('-C', 'other', 'commit', '-qm', 'Unrelated');
  const old = git('-C', 'other', 'rev-parse', 'HEAD');
  for (const action of ['import', 'share']) {
    await assert.rejects(a.action(action, { directory: at('other') }), /not a Postgirl workspace/);
  }
  await assert.rejects(a.action('share', { directory: at('fresh'), remote: at('other') }), /not a Postgirl workspace/);
  assert.equal((await a('state')).workspaceGit, null);
  await assert.rejects(a.action('create', { name: ' ', directory: at('team') }), /name/);
  const created = await a.action('create', { name: 'Team', directory: at('team') });
  await assert.rejects(a.action('remote', { remote: at('other') }), /not a Postgirl workspace/);
  assert.equal(git('-C', 'other', 'rev-parse', 'HEAD'), old);
  assert.equal(git('-C', 'team', 'remote'), '');
  await fs.writeFile(at('team', 'unrelated.txt'), 'do not touch');
  assert.match((await a.action('sync')).error, /manual or uncommitted/);
  assert.equal(await fs.readFile(at('team', 'unrelated.txt'), 'utf8'), 'do not touch');
  await fs.unlink(at('team', 'unrelated.txt'));
  await fs.writeFile(at('team', 'README.md'), 'bad');
  git('-C', 'team', 'commit', '-qam', 'Wrong README');
  const b = await launch('fresh-client');
  await assert.rejects(b.action('import', { directory: at('team') }), /not a Postgirl workspace/);
  assert.equal((await b('state')).workspaces.length, 1);
  await assert.rejects(a('workspace-git/sync', { workspaceId: 'wrong' }), { status: 409 });
  await a('workspaces/' + created.workspaceId, undefined, 'DELETE');
  assert.equal((await a('state')).workspaceGit, null);
  assert.equal(await fs.readFile(at('team', 'README.md'), 'utf8'), 'bad');
});

test('a remote outage allows local commits and automatic periodic sync delivers changes after recovery', async (t) => {
  const { at, launch, git } = await repos(t);
  const options = { intervalMs: 1200, debounceMs: 50 };
  const a = await launch('first', options), b = await launch('second', options);
  const created = await a.action('create', { name: 'Shared', directory: at('first'), remote: at('remote') });
  git('clone', '--quiet', 'remote', 'second');
  await b.action('import', { directory: at('second') });
  await fs.rename(at('remote'), at('offline'));
  await a('collections', { name: 'Offline edits' });
  await waitFor(async () => {
    const current = await a('workspace-git');
    return current.error && current.head !== created.head;
  }, { timeoutMs: 12000, label: 'offline automatic commit' });
  await fs.rename(at('offline'), at('remote'));
  await waitFor(async () => (await b('state')).collections[0]?.name === 'Offline edits', { timeoutMs: 16000, label: 'automatic pull' });
  assert.equal(git('-C', 'first', 'rev-parse', 'HEAD'), git('-C', 'second', 'rev-parse', 'HEAD'));
});

test('connecting independent workspaces preserves both collections and converges on one identity without extra commits', async (t) => {
  const { at, launch, git } = await repos(t);
  const a = await launch('first'), b = await launch('second');
  await a('collections', { name: 'Team' });
  const first = await a.action('share', { directory: at('first'), remote: at('remote') });
  await b('collections', { name: 'Personal' });
  const second = await b.action('share', { remote: at('remote') });
  assert.equal(second.conflictCount, 0);
  assert.equal(second.error, '');
  assert.notEqual(first.workspaceId, second.workspaceId);
  const manifest = JSON.parse(await fs.readFile(path.join(second.directory, 'workspace.json'), 'utf8'));
  assert.equal(manifest.id, first.workspaceId);
  for (const client of [a, b]) {
    assert.equal((await client.action('sync')).head, second.head);
    assert.deepEqual((await client('state')).collections.map(item => item.name).sort(), ['Personal', 'Team']);
  }
  await assert.rejects(b.action('create', { name: 'Another', remote: at('remote') }), /already/);
  const passphrase = 'local test backup phrase';
  const backup = await b('backup/export', { passphrase });
  const restored = await launch('restored');
  await restored('backup/import', { backup, passphrase });
  assert.equal((await restored('state')).workspaceGit, null);
  assert.equal((await restored('state')).collections.length, 2);
  assert.equal(git('-C', 'remote', 'rev-parse', 'HEAD'), second.head);
});

test('manual fast-forward, origin removal, local commits on quit and subsequent restart preserve workspace data', async t => {
  const { at, launch, git } = await repos(t);
  const a = await launch('first');
  const first = await a.action('share', { directory: at('first'), remote: at('remote') });
  git('clone', '--quiet', 'remote', 'other');
  let b = await launch('second', { intervalMs: 120000, debounceMs: 120000 });
  await b.action('import', { directory: at('other') });
  await a('collections', { name: 'Team' });
  const next = await a.action('sync');
  git('-C', 'other', 'pull', '--quiet', '--ff-only');
  assert.equal((await b.action('sync')).head, next.head);
  assert.equal((await b('state')).collections[0].name, 'Team');
  git('-C', 'other', 'remote', 'remove', 'origin');
  assert.match((await b.action('sync')).error, /origin changed/);
  await b.action('remote', { remote: '' });
  await b('collections', { name: 'Offline' });
  await b.close();
  assert.notEqual(git('-C', 'other', 'rev-parse', 'HEAD'), next.head);
  b = await launch('second');
  assert.equal((await b('workspace-git')).remote, '');
  assert.equal((await b('state')).activeWorkspaceId, first.workspaceId);
  assert.equal((await b('state')).collections.length, 2);
  assert.equal(git('-C', 'remote', 'rev-parse', 'HEAD'), next.head);
  await assert.rejects(b.action('remote', { remote: 'https://example.test/repo?key=example' }), /query parameters/);
});

test('the editor reloads clean tabs on pull and keeps an edited draft until explicitly replaced', async t => {
  const { editor } = require('./renderer-editor.cjs');
  const { at, launch, git } = await repos(t);
  const a = await launch('first'), b = await launch('second');
  git('-C', 'remote', 'symbolic-ref', 'HEAD', 'refs/heads/team');
  const { id: collectionId } = await a('collections', { name: 'Team' });
  const { id } = await a.save(collectionId);
  const link = await a.action('share', { directory: at('first'), remote: at('remote') });
  assert.equal(link.remoteBranch, 'team');
  git('clone', '--quiet', 'remote', 'second');
  await b.action('import', { directory: at('second') });
  const { $, input, click, window } = await editor(t, { origin: b.origin });
  assert.equal($('#url').value, 'https://example.test/items');
  await a.save(collectionId, { id, url: 'https://example.test/revised' });
  await a.action('sync');
  const revised = await b.action('sync');
  await window.Postgirl.workspaceGit.poll();
  assert.equal($('#url').value, 'https://example.test/revised');
  input('#url', 'https://example.test/draft');
  await a.save(collectionId, { id, url: 'https://example.test/final' });
  await a.action('sync');
  await b.action('sync');
  await assert.rejects(b('requests', { collectionId, request: { id, url: 'https://example.test/old' }, gitRevision: revised.revision }), { status: 409 });
  await window.Postgirl.workspaceGit.poll();
  assert.equal($('#url').value, 'https://example.test/draft');
  assert.match($('#tabHint').textContent, /draft retained/);
  click('#saveButton');
  await waitFor(() => $('#dialogTitle').textContent.includes('Replace the synced request'));
  click('#dialogCancel');
  await waitFor(() => !window.Postgirl.workbench.active.saving);
  assert.equal((await b('state')).collections[0].items[0].url, 'https://example.test/final');
  click('#saveButton');
  click('#dialogSubmit');
  await waitFor(() => $('#toast').textContent.includes('Request saved'));
  assert.equal((await b('state')).collections[0].items[0].url, 'https://example.test/draft');
});

test('a valid checkout with an incompatible origin is rejected, but an offline clone can still open', async t => {
  const { at, launch, git } = await repos(t);
  const a = await launch('first'), b = await launch('second');
  await a.action('share', { directory: at('first'), remote: at('remote') });
  git('clone', '--quiet', 'remote', 'second');
  await fs.writeFile(at('first', 'unexpected'), 'foreign');
  git('-C', 'first', 'add', '.');
  git('-C', 'first', 'commit', '-qm', 'Foreign file');
  git('-C', 'first', 'push', '-q', 'origin', 'HEAD');
  await assert.rejects(b.action('import', { directory: at('second') }), /not a Postgirl workspace/);
  assert.equal((await b('state')).workspaceGit, null);
  await fs.rename(at('remote'), at('offline'));
  const clone = await b.action('import', { directory: at('second') });
  assert.ok(clone.error);
  assert.equal((await b('state')).workspaceGit.head, clone.head);
});

test('Postgirl creates branded repositories and preserves the exact format of a previous team clone', async t => {
  const { at, launch, git } = await repos(t);
  const a = await launch('first'), b = await launch('second');
  await a.action('share', { directory: at('first') });
  const readManifest = async () => JSON.parse(await fs.readFile(at('first', 'workspace.json'), 'utf8'));
  const manifest = await readManifest();
  assert.equal(manifest.format, 'postgirl-workspace');
  assert.match(README, /^# Postgirl workspace/);
  const legacyReadme = '# Desktop Local workspace\n\nThis repository is managed by Desktop Local. Do not edit its files manually.\n\nClone the repository and open its folder from Git workspaces in Desktop Local.\n';
  await fs.writeFile(at('first', 'README.md'), legacyReadme);
  git('-C', 'first', 'commit', '-qam', 'Mismatched README');
  await assert.rejects(b.action('import', { directory: at('first') }), /not a Postgirl workspace/);
  manifest.format = 'desktop-local-workspace';
  await fs.writeFile(at('first', 'workspace.json'), JSON.stringify(manifest, null, 2) + '\n');
  git('-C', 'first', 'commit', '-qam', 'Previous workspace');
  const head = git('-C', 'first', 'rev-parse', 'HEAD');
  const opened = await b.action('import', { directory: at('first') });
  assert.equal(opened.head, head);
  await b('collections', { name: 'Updated from Postgirl' });
  const saved = await b.action('sync');
  assert.equal(saved.error, '');
  assert.notEqual(saved.head, head);
  assert.deepEqual(await readManifest(), manifest);
  assert.equal(await fs.readFile(at('first', 'README.md'), 'utf8'), legacyReadme);
  assert.equal((await b.action('sync')).head, saved.head);
});

test('opening earlier collection metadata in a clone preserves the commit until the next edit', async t => {
  const { at, launch, git } = await repos(t);
  const a = await launch('first'), b = await launch('second');
  const collection = await a('import/collection', {
    info: { name: 'Sample' }, item: [{ name: 'Group', item: [
      { name: 'Health', request: { method: 'GET', url: 'https://example.test/health' } }
    ] }]
  });
  await a.action('share', { directory: at('repo') });
  for (const relative of git('-C', 'repo', 'ls-files', 'collections').split('\n')) {
    const file = at('repo', relative);
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, text.replace(/"import(Source|Auth|Body)/g, '"desktop$1'));
  }
  git('-C', 'repo', 'commit', '-qam', 'Previous metadata');
  const head = git('-C', 'repo', 'rev-parse', 'HEAD');
  const imported = await b.action('import', { directory: at('repo') });
  assert.equal(imported.head, head);
  const current = (await b('state')).collections[0];
  assert.deepEqual(current.importSource, collection.importSource);
  assert.deepEqual(current.items, collection.items);
  assert.equal((await b.action('sync')).head, head);
});
