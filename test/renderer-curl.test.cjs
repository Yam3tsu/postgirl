const test = require('node:test');
const assert = require('node:assert/strict');
const { editor } = require('./renderer-editor.cjs');
const { createBackend } = require('../backend/server.cjs');
const { api, startHttpServer, waitFor } = require('./helpers.cjs');

async function setup(t) {
  // Volatile store also works on builders without a system keyring.
  const backend = await createBackend({ dataPath: null });
  t.after(() => backend.close());
  const call = (path, body, method) => api(backend.origin, '/api/' + path, { body, method });
  return { backend, call };
}

test('pasting a browser cURL fills the current draft and sends exactly once only on demand', async (t) => {
  const { backend, call } = await setup(t);
  const seen = [];
  const local = await startHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, body, cookie: req.headers.cookie, type: req.headers['content-type'], custom: req.headers['x-demo'] });
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
  t.after(() => local.close());
  const { $, click, input, paste, calls, send } = await editor(t, backend);
  click('#newRequestButton');
  input('#requestNameInput', 'My draft');
  input('#preRequest', 'pm.variables.set("foo","bar")');
  input('#tests', 'pm.test("OK", () => pm.response.to.have.status(200))');
  input('#headers', '{broken');
  input('#graphqlQuery', 'query { old }');
  input('#grpcProto', 'stale');
  input('#grpcMetadata', 'invalid');
  $('#binaryFile').dataset.fileBase64 = 'YWJj';
  const address = local.origin + '/echo?tag=a&tag=b&raw=one%20two%2Bz';
  const start = calls.length;
  assert.equal(paste(`  curl '${address}' \\
      --request PATCH --location -H 'Content-Type: application/json' \\
      -H 'X-Demo: local' --cookie 'region=it; theme=dark' \\
      --data-raw '{"name":"Ada Lovelace"}'`), true);
  assert.equal(calls.length, start);
  assert.equal($('#url').value, address);
  assert.equal($('#method').value, 'PATCH');
  assert.equal($('#requestNameInput').value, 'My draft');
  assert.match($('#preRequest').value, /variables/);
  assert.match($('#tests').value, /have.status/);
  assert.equal($('#graphqlQuery').value + $('#grpcProto').value + $('#binaryFile').dataset.fileBase64, '');
  assert.equal($('#queryRows').children.length, 3);
  assert.equal($('#queryRows .pair-row:last-child [data-pair-value]').value, 'one two+z');
  assert.equal($('#body').value, '{"name":"Ada Lovelace"}');
  assert.equal($('[data-panel="body"]').classList.contains('hidden'), false);
  assert.equal(JSON.parse($('#headers').value).Cookie, 'region=it; theme=dark');
  const before = await call('state');
  assert.equal(before.history.length + before.collections.length + seen.length, 0);
  assert.equal(paste('https://example.test/ordinary'), false);
  assert.equal(paste("curl -H 'broken"), true);
  assert.match($('#toast').textContent, /unterminated/);
  assert.equal($('#url').value, address);
  await send();
  assert.deepEqual(seen, [{ method: 'PATCH', url: '/echo?tag=a&tag=b&raw=one%20two%2Bz',
    body: '{"name":"Ada Lovelace"}', cookie: 'region=it; theme=dark', type: 'application/json', custom: 'local' }]);
  assert.match($('#testResults').textContent, /✓ OK/);
  assert.deepEqual((await call('cookies')).cookies, []);
  click('[data-tab=query]');
  input('#queryRows .pair-row:first-child [data-pair-value]', 'changed value');
  click('#queryRows .pair-row:last-child [data-pair-enabled]');
  assert.equal($('#url').value, local.origin + '/echo?tag=changed+value&tag=b');
  await send();
  assert.equal(seen[1].url, '/echo?tag=changed+value&tag=b');
  click('#queryRows .pair-remove');
  assert.equal($('#url').value, local.origin + '/echo?tag=b');
  input('#url', address);
  assert.equal($('#queryRows').children.length, 3);
  paste('curl ' + local.origin + '/next');
  assert.equal($('#method').value, 'GET');
  assert.equal($('#body').value, '');
  assert.deepEqual(JSON.parse($('#headers').value), {});
  assert.equal($('#queryRows [data-pair-key]').value, '');
});

test('URL paste retains saved request identity, folder and scripts, replaces auth and loads forms, files and custom methods', async (t) => {
  const { backend, call } = await setup(t);
  const collectionId = (await call('collections', { name: 'Orders' })).id;
  const folderId = (await call('folders', { collectionId, name: 'US' })).id;
  const old = await call('requests', { collectionId, folderId, request: {
    name: 'Update', url: 'https://example.test/old', method: 'DELETE', tests: 'pm.test("saved")',
    auth: { type: 'bearer', values: [{ key: 'token', value: 'sample' }] }, importAuthInherited: true,
    importSource: { request: { body: { mode: 'graphql' }, description: 'keep' } }
  } });
  const { $, click, paste, input, key } = await editor(t, backend);
  paste(`curl.exe -XPROPFIND 'https://example.test/upload?first=1' -u 'user:abc:123' -F 'title="hello world"' -F 'file=@upload.txt'`);
  assert.equal($('#authType').value, 'basic');
  assert.equal($('#authFields [data-key=password]').value, 'abc:123');
  assert.equal($('#bodyMode').value, 'formdata');
  assert.equal($('#bodyRows [data-pair-value]').value, 'hello world');
  assert.equal($('#bodyRows input[type=file]').dataset.fileName, 'upload.txt');
  assert.match($('#toast').textContent, /select it again/);
  assert.equal($('#requestFolder').value, folderId);
  assert.equal($('#method').value, 'PROPFIND');
  const saved = () => call('state').then((s) => s.collections[0].items[0].item);
  assert.equal((await saved())[0].method, 'DELETE');
  input('#queryRows [data-pair-value]', 'hello');
  click('#saveButton');
  await waitFor(() => $('#toast').textContent.includes('Request saved'));
  const items = await saved();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, old.id);
  assert.equal(items[0].name, 'Update');
  assert.equal(items[0].tests, 'pm.test("saved")');
  assert.equal(items[0].importAuthChanged, true);
  assert.deepEqual(items[0].importSource.request, { description: 'keep' });
  assert.equal(items[0].method, 'PROPFIND');
  assert.equal($('#url').value, 'https://example.test/upload?first=hello');
  input('#url', 'curl -G --data-urlencode "q=a b" https://example.test/find');
  assert.equal($('#url').value, 'https://example.test/find?q=a%20b');
  assert.equal($('#authType').value, 'none');
  assert.equal($('#bodyMode').value, 'raw');
  assert.equal($('#bodyRows input[type=file]'), null);
  input('#url', "curl -X 'broken");
  assert.equal($('#url').value, 'https://example.test/find?q=a%20b');
  $('#url').value = 'curl --data-binary @body.dat https://example.test/put';
  key('#url', 'Enter');
  assert.equal($('#bodyMode').value, 'binary');
  assert.equal($('#binaryFile').dataset.fileName, 'body.dat');
  assert.equal((await call('state')).history.length, 0);
});

test('drafts stay in memory while saved tabs, active index and layout survive reopening', async (t) => {
  const { backend, call } = await setup(t);
  const collectionId = (await call('collections', { name: 'Local' })).id;
  for (const name of ['One', 'Two']) await call('requests', { collectionId, request: { name, url: 'https://example.test/' + name } });
  const { $, click, input, paste, key } = await editor(t, backend);
  click('.request-item:last-child');
  click('#layoutButton');
  assert.ok($('#panels').classList.contains('stacked'));
  key('#splitter', 'ArrowUp');
  assert.equal($('#splitter').getAttribute('aria-valuenow'), '45');
  await waitFor(async () => (await call('state')).editorSession?.layout === 'stacked');
  const stored = (await call('state')).editorSession;
  assert.equal(stored.activeIndex, 1);
  assert.equal(stored.tabs.length, 2);
  const reopened = await editor(t, backend);
  assert.equal(reopened.$('#requestNameInput').value, 'Two');
  assert.equal(reopened.$('#openRequests').children.length, 2);
  assert.equal(reopened.$('#splitter').getAttribute('aria-orientation'), 'horizontal');
  key('#url', 't', true);
  paste("curl https://example.test/hidden -b 'region=it' --json '{}'");
  input('#headers', '{"unfinished"');
  click('#openRequests .request-sheet:first-child [role=tab]');
  assert.equal($('#requestNameInput').value, 'One');
  key('#url', 'Tab', true);
  key('#url', 'Tab', true);
  assert.equal($('#headers').value, '{"unfinished"');
  assert.equal($('#url').value, 'https://example.test/hidden');
  assert.equal($('#body').value, '{}');
  assert.equal(JSON.stringify(await call('state')).includes('hidden'), false);
  key('#url', 'w', true);
  click('#dialogCancel');
  assert.equal($('#openRequests').children.length, 3);
  click('.request-sheet.current .sheet-close'); click('#dialogSubmit');
  await waitFor(() => $('#openRequests').children.length === 2);
  click('#closeOthers');
  assert.equal($('#openRequests').children.length, 1);
  click('#reopenTab');
  assert.equal($('#openRequests').children.length, 2);
  click('#closeAll');
  assert.equal($('#url').value, '');
  click('[data-tool=mcp]');
  assert.ok($('#clientView').classList.contains('hidden'));
  assert.ok(!$('#mcpView').classList.contains('hidden'));
  click('[data-tool=client]');
  assert.ok(!$('#clientView').classList.contains('hidden'));
  assert.ok($('#mcpView').classList.contains('hidden'));
  input('#collectionSearch', 'Two');
  assert.equal($('.request-item').textContent, 'GETTwo');
  await waitFor(async () => (await call('state')).editorSession?.tabs.length === 0);
});

test('cancel aborts loopback HTTP, history opens detached copies and allows filtering, removing and clearing', async (t) => {
  const { backend, call } = await setup(t);
  let pending = false;
  let closed = false;
  const local = await startHttpServer((req, res) => {
    if (req.url === '/pending') { pending = true; res.on('close', () => { closed = true; }); return; }
    if (req.url === '/redirect') res.writeHead(302, { location: '/end' });
    res.end('result');
  });
  t.after(() => { local.server.closeAllConnections(); return local.close(); });
  const { $, click, input, paste, send } = await editor(t, backend);
  paste('curl ' + local.origin + '/pending');
  click('#sendButton');
  await waitFor(() => pending);
  click('#openDraft');
  assert.equal($('#sendButton').disabled, false);
  click('#openRequests [role=tab]');
  assert.equal($('#sendButton').disabled, true);
  click('#cancelSend');
  await waitFor(() => closed && !$('#sendButton').disabled);
  assert.match($('#responseSummary').textContent, /cancelled/);
  assert.equal((await call('state')).history.length, 0);
  input('#url', local.origin + '/redirect');
  click('#followRedirects');
  await send();
  assert.match($('#responseMeta').textContent, /302/);
  input('#url', local.origin + '/after');
  await send();
  click('[data-side=history]');
  assert.equal($('#historyList').children.length, 2);
  input('#historySearch', 'redirect');
  assert.equal($('#historyList').children.length, 1);
  click('.history-entry');
  assert.equal($('#url').value, local.origin + '/redirect');
  assert.equal($('#duplicateRequestButton').disabled, true);
  click('.remove-history');
  await waitFor(() => !$('.history-entry'));
  input('#historySearch', '');
  click('#clearHistory');
  click('#dialogSubmit');
  await waitFor(() => $('#clearHistory').disabled);
  assert.equal((await call('state')).history.length, 0);
});

test('without a desktop keyring a pasted cookie still reaches the local server and a refused save leaves the collection intact', async (t) => {
  const { withBackend } = require('./helpers.cjs');
  const { backend } = await withBackend(t);
  const local = await startHttpServer((req, res) => res.end(req.headers.cookie || 'missing'));
  t.after(() => local.close());
  const call = (path, body) => api(backend.origin, '/api/' + path, { body });
  const collectionId = (await call('collections', { name: 'Local' })).id;
  const old = await call('requests', { collectionId, request: { url: local.origin + '/before', name: 'Sample' } });
  const { $, paste, send, click } = await editor(t, backend);
  const source = `curl -b 'region=it' ${local.origin}/after`;
  paste(source);
  await send();
  assert.equal($('#responseBody').textContent, 'region=it');
  assert.match($('#toast').textContent, /History was not saved/);
  assert.equal((await call('state')).history.length, 0);
  click('#saveButton');
  await waitFor(() => $('#toast').textContent.startsWith('OS secure storage'));
  await assert.rejects(call('import/curl', { source }), /secure storage/);
  const state = await call('state');
  assert.equal(state.collections.length, 1);
  assert.equal(state.collections[0].items[0].url, old.url);
  await call('collections', { name: 'Still works' });
});
