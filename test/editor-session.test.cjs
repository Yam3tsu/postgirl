const test = require('node:test');
const assert = require('node:assert/strict');
const { editorSession } = require('../backend/editor-session.cjs');
const { importCollectionV21, exportCollectionV21 } = require('../backend/collection.cjs');
const { withBackend, api, startHttpServer } = require('./helpers.cjs');

test('restoring saved tabs resolves folder moves and prunes missing, foreign and duplicate requests', () => {
  const ref = { collectionId: 'old', requestId: 'one' };
  const state = {
    editorSessions: [{ workspaceId: 'a', layout: 'stacked', activeIndex: 2, tabs: [
      { requestId: 'missing' }, { requestId: 'foreign' }, ref, ref, null, { requestId: 'two', collectionId: 'new' }
    ] }],
    collections: [
      { id: 'new', workspaceId: 'a', items: [{ id: 'folder', item: [{ id: 'one' }] }, { id: 'two' }] },
      { id: 'other', workspaceId: 'b', items: [{ id: 'foreign' }] }
    ]
  };
  assert.deepEqual(editorSession(state, 'a'), {
    workspaceId: 'a', activeIndex: 0, layout: 'stacked',
    tabs: [{ collectionId: 'new', requestId: 'one' }, { collectionId: 'new', requestId: 'two' }]
  });
  assert.equal(editorSession(state, 'b'), null);
  assert.throws(() => editorSession(state, 'a', { tabs: [ref], activeIndex: 0 }), /unique/);
  assert.throws(() => editorSession(state, 'a', { tabs: [], activeIndex: 2 }), /active tab/);
  assert.throws(() => editorSession(state, 'a', { tabs: Array(101) }), /100/);
});

test('workspace session stores references only and history deletion stays in the active workspace', async (t) => {
  const { backend } = await withBackend(t);
  const local = await startHttpServer((_req, res) => res.end('ok'));
  t.after(() => local.close());
  const call = (path, body, method) => api(backend.origin, '/api/' + path, { body, method });
  const workspaceId = (await call('state')).activeWorkspaceId;
  const collectionId = (await call('collections', { name: 'One' })).id;
  const requestId = (await call('requests', { collectionId, request: { url: local.origin } })).id;
  const ref = { collectionId, requestId };
  const input = { workspaceId, tabs: [{ ...ref, body: 'draft' }], activeIndex: 0, draft: 'hidden' };
  const projected = { workspaceId, tabs: [ref], activeIndex: 0, layout: 'split' };
  assert.deepEqual(await call('editor-session', input, 'PUT'), projected);
  await assert.rejects(call('editor-session', { ...input, tabs: [ref, ref] }, 'PUT'), { status: 400 });
  const { historyId } = await call('send', { url: local.origin });
  const other = await call('workspaces', { name: 'Two' });
  assert.equal((await call('state')).editorSession, null);
  await assert.rejects(call('editor-session', input, 'PUT'), { status: 409 });
  await assert.rejects(call('editor-session', { ...input, workspaceId: other.id }, 'PUT'), { status: 400 });
  await assert.rejects(call('history/' + historyId, undefined, 'DELETE'), { status: 404 });
  await call('send', { url: local.origin });
  assert.deepEqual(await call('history', undefined, 'DELETE'), { deleted: 1 });
  await call('workspace/active', { workspaceId });
  const state = await call('state');
  assert.equal(state.editorSessions, undefined);
  assert.deepEqual(state.editorSession, projected);
  assert.equal(state.history[0].id, historyId);
  await call('requests/' + collectionId + '/' + requestId, undefined, 'DELETE');
  assert.deepEqual((await call('state')).editorSession.tabs, []);
  await call('workspaces/' + workspaceId, undefined, 'DELETE');
  assert.equal((await call('state')).editorSession, null);
});

test('collection redirect setting is preserved on import and export alongside unrelated options', () => {
  const profile = { followRedirects: false, other: 42 };
  const collection = importCollectionV21({ info: { name: 'Test' }, item: [
    { name: 'One', request: 'https://example.test/one', protocolProfileBehavior: profile },
    { name: 'Two', request: 'https://example.test/two' }
  ] });
  assert.equal(collection.items[0].followRedirects, false);
  assert.equal(collection.items[1].followRedirects, true);
  assert.deepEqual(exportCollectionV21(collection).item[0].protocolProfileBehavior, profile);
  collection.items[0].followRedirects = true;
  collection.items[1].followRedirects = false;
  const [first, second] = exportCollectionV21(collection).item;
  assert.equal(first.protocolProfileBehavior.followRedirects, true);
  assert.equal(second.protocolProfileBehavior.followRedirects, false);
});
