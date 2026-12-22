const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { JSDOM } = require('jsdom');
const { Script } = require('node:vm');
const { waitFor, withBackend } = require('./helpers.cjs');
const { editor } = require('./renderer-editor.cjs');
const { README } = require('../backend/workspace-format.cjs');

test('only API Client and MCP appear in navigation and both retain access to workspace sharing and sync', async t => {
  const { backend, directory } = await withBackend(t);
  const remote = path.join(directory, 'remote.git');
  execFileSync('git', ['init', '--bare', '--quiet', remote]);
  const { $, click, input, calls } = await editor(t, backend);
  const views = [...$('.tool-nav').querySelectorAll('button')];
  assert.deepEqual(views.map(button => button.textContent), ['API Client', 'MCP']);
  assert.equal(views[0].getAttribute('aria-pressed'), 'true');
  assert.equal($('#gitView'), null);
  assert.equal($('#gitWorkspaceLabel').textContent, 'Share');
  click('#gitWorkspaceButton');
  input('#repoDirectory', path.join(directory, 'shared'));
  input('#repoRemote', remote);
  click('#submitWorkspaceGit');
  const completed = async action => {
    await waitFor(() => !$('#closeWorkspaceGit').disabled, { timeoutMs: 10000, label: action });
    assert.equal($('#workspaceGitError').textContent, '');
    assert.ok($('#workspaceGitBackdrop').classList.contains('hidden'));
    assert.ok(calls.includes('/api/workspace-git/' + action));
  };
  await completed('share');
  assert.equal($('#gitWorkspaceLabel').textContent, 'Sync');
  assert.equal(execFileSync('git', ['-C', remote, 'show', 'HEAD:README.md'], { encoding: 'utf8' }), README);

  click('[data-tool=mcp]');
  click('#gitWorkspaceButton');
  assert.equal($('#repoRemote').value, remote);
  click('#syncWorkspace');
  await completed('sync');
  assert.equal(views[1].getAttribute('aria-pressed'), 'true');
  assert.ok(!$('#mcpView').classList.contains('hidden'));
  assert.match($('#workspaceSyncText').textContent, /Shared via Git/);
});

async function dialog(t, initial) {
  const renderer = path.resolve(__dirname, '../renderer');
  const dom = new JSDOM(await fs.readFile(path.join(renderer, 'index.html'), 'utf8'), { runScripts: 'outside-only' });
  const { window } = dom;
  t.after(() => window.close());
  const $ = selector => window.document.querySelector(selector);
  window.localApp = { chooseWorkspaceFolder: async () => '/example/clone' };
  const filename = path.join(renderer, 'workspace-git.js');
  new Script(await fs.readFile(filename, 'utf8'), { filename }).runInContext(dom.getInternalVMContext());
  const state = { data: { workspaces: [{ id: 'one', name: 'Orders' }, { id: 'two', name: 'New' }],
    activeWorkspaceId: 'one', workspaceGit: initial } };
  const calls = [];
  const server = { result: initial, refreshes: 0 };
  const refresh = async () => { server.refreshes++; state.data.workspaceGit = server.result; git.render(); };
  const git = window.PostgirlWorkspaceGit({
    state, refresh,
    async resetWorkspaceView() { state.data.activeWorkspaceId = server.result.workspaceId; await refresh(); },
    toast(message) { server.message = message; },
    async api(route, body) {
      calls.push({ route, body });
      if (server.error) throw new Error(server.error);
      return server.result;
    }
  });
  const visible = selector => !$(selector).classList.contains('hidden');
  const click = selector => $(selector).click();
  const submit = async (selector = '#submitWorkspaceGit') => {
    click(selector);
    await waitFor(() => !$('#closeWorkspaceGit').disabled, { label: 'Git operation' });
  };
  const input = (selector, value) => {
    $(selector).value = value;
    $(selector).dispatchEvent(new window.Event('input'));
  };
  git.render();
  return { $, window, git, state, server, calls, click, submit, visible, input };
}

const repo = { workspaceId: 'one', branch: 'main', remoteBranch: 'main', directory: '/example/repo', remote: '', revision: 0 };

test('Git dialog shares the current workspace, connects and removes a remote and refreshes after a pull', async t => {
  const { $, git, server, calls, click, submit, visible, input } = await dialog(t);
  assert.equal($('#gitWorkspaceLabel').textContent, 'Share');
  click('#gitWorkspaceButton');
  assert.match($('#repoIntro').textContent, /Orders/);
  server.result = repo;
  await submit();
  assert.equal(calls.at(-1).route, '/workspace-git/share');
  assert.equal(calls.at(-1).body.workspaceId, 'one');
  assert.equal($('#gitWorkspaceLabel').textContent, 'Sync');
  assert.match(server.message, /locally/);
  click('#workspaceSyncStatus');
  assert.equal($('#repoLocation').textContent, repo.directory);
  assert.ok($('#submitWorkspaceGit').disabled);
  input('#repoRemote', '/example/remote');
  server.result = { ...repo, remote: '/example/remote', lastSync: new Date().toISOString() };
  await submit();
  assert.equal(calls.at(-1).route, '/workspace-git/remote');
  assert.equal(calls.at(-1).body.remote, server.result.remote);
  assert.match(server.message, /synchronized/);
  const old = server.refreshes;
  server.result = { ...server.result, busy: true };
  await git.poll();
  assert.equal(server.refreshes, old);
  assert.match($('#workspaceSyncText').textContent, /Syncing/);
  server.result = { ...server.result, busy: false, revision: 1 };
  await git.poll();
  assert.equal(server.refreshes, old + 1);
  click('#gitWorkspaceButton');
  assert.ok(visible('#disconnectWorkspaceRemote'));
  await submit('#syncWorkspace');
  assert.equal(calls.at(-1).route, '/workspace-git/sync');
  click('#gitWorkspaceButton');
  server.result = { ...repo, revision: 1 };
  await submit('#disconnectWorkspaceRemote');
  assert.equal(calls.at(-1).body.remote, '');
  server.result = { ...repo, revision: 1, error: 'Offline' };
  await git.poll();
  click('#gitWorkspaceButton');
  assert.equal($('#workspaceGitError').textContent, 'Offline');
  click('#closeWorkspaceGit');
  assert.ok(!visible('#workspaceGitBackdrop'));
});

test('add clone validates a selected path, keeps it after a rejected import and switches to the imported workspace', async t => {
  const { $, state, server, calls, click, submit, visible, input } = await dialog(t);
  click('#gitWorkspaceButton');
  click('[data-repo-mode=import]');
  assert.ok(!visible('#repoRemoteRow'));
  await submit();
  assert.match($('#workspaceGitError').textContent, /Choose/);
  assert.equal(calls.length, 0);
  click('#browseRepository');
  await waitFor(() => $('#repoDirectory').value);
  server.error = 'This repository is not a Postgirl workspace.';
  await submit();
  assert.equal($('#workspaceGitError').textContent, server.error);
  assert.equal($('#repoDirectory').value, '/example/clone');
  server.error = '';
  server.result = { ...repo, workspaceId: 'two' };
  await submit();
  assert.equal(calls.at(-1).route, '/workspace-git/import');
  assert.equal(calls.at(-1).body.directory, '/example/clone');
  assert.equal(state.data.activeWorkspaceId, 'two');
  click('#workspaceSyncStatus');
  click('[data-repo-mode=create]');
  assert.ok(visible('#repoNameRow'));
  input('#repoName', 'Orders');
  server.result = repo;
  await submit();
  assert.equal(calls.at(-1).route, '/workspace-git/create');
  assert.equal(calls.at(-1).body.name, 'Orders');
  assert.equal(state.data.activeWorkspaceId, 'one');
});

test('conflicts display coupled API Client tabs, safe highlights, deletion and one version choice per file', async t => {
  const local = { name: 'Edit', method: 'PUT', url: '/v1?id=2', body: '<script>example</script>\nsame\npaid', headers: { Accept: 'text' } };
  const remote = { name: 'Edit', method: 'POST', url: '/v2?id=3', body: 'remote\nsame\nshipped', headers: { Accept: 'json' } };
  const conflict = { ...repo, token: 'revision', conflictCount: 2, conflicts: [
    { name: 'Edit', kind: 'request', file: 'a', local: { request: local }, remote: { request: remote }, fields: ['request.body'] },
    { name: 'Folder', kind: 'record', file: 'b', local: { folder: { name: 'Folder' } }, remote: null, fields: ['record'] }
  ] };
  const { $, window, server, calls, click, submit, visible } = await dialog(t, conflict);
  const count = selector => window.document.querySelectorAll(selector).length;
  click('#gitWorkspaceButton');
  await waitFor(() => visible('#workspaceConflictBackdrop'));
  assert.equal(count('.diff-pane'), 2);
  assert.equal(count('.diff-url mark'), 2);
  assert.equal(count('.diff-tabs [data-section=Body][aria-pressed=true]'), 2);
  assert.equal(count('.diff-content mark'), 4);
  assert.equal($('.remote .diff-content mark:last-of-type').textContent, 'shipped');
  assert.equal(count('.diff-content script'), 0);
  assert.match($('.local .diff-content').textContent, /<script>/);
  click('.remote [data-section=Headers]');
  assert.equal(count('[data-section=Headers][aria-pressed=true]'), 2);
  assert.equal($('.remote .diff-content mark').textContent, 'json');
  click('[data-choice=remote]');
  assert.ok($('#resolveWorkspaceConflicts').disabled);
  click('#conflictNext');
  assert.match($('.remote .deleted').textContent, /Deleted/);
  click('[data-choice=local]');
  click('#conflictPrevious');
  assert.equal($('[data-choice=remote]').getAttribute('aria-pressed'), 'true');
  assert.equal($('#resolveWorkspaceConflicts').disabled, false);
  server.result = { ...repo, revision: 2, conflictCount: 0 };
  await submit('#resolveWorkspaceConflicts');
  assert.equal(calls.at(-1).route, '/workspace-git/resolve');
  assert.equal(calls.at(-1).body.token, conflict.token);
  assert.deepEqual({ ...calls.at(-1).body.choices }, { a: 'remote', b: 'local' });
  assert.ok(!visible('#workspaceConflictBackdrop'));
  assert.ok(!visible('#workspaceGitBackdrop'));
});
