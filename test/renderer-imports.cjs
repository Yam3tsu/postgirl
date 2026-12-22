const assert = require('node:assert/strict');
const { answerDialogTextarea, confirmDialog } = require('./renderer-fixtures.cjs');
const { api, waitFor } = require('./helpers.cjs');

async function importYamlAndHar(doc, window, ui) {
  const importInput = doc.querySelector('#importFile');
  Object.defineProperty(importInput, 'files', { configurable: true, value: [{ name: 'service.yaml', size: 100, text: async () => 'openapi: 3.0.3\ninfo:\n  title: YAML UI\n  version: 1.0.0\npaths:\n  /ready:\n    get:\n      summary: Ready\n' }] });
  importInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => ui.state.data.collections.some((collection) => collection.name === 'YAML UI'), { label: 'OpenAPI YAML file import UI' });
  assert.equal(doc.querySelector('#toast').textContent, 'Imported API YAML UI');
  const harDocument = JSON.stringify({ log: { version: '1.2', entries: [
    { request: { method: 'GET', url: 'https://har-ui.example.test/items?q=one', queryString: [{ name: 'q', value: 'one' }] } },
    { request: { method: 'POST', url: 'https://har-ui.example.test/upload', postData: { mimeType: 'multipart/form-data', params: [{ name: 'file', fileName: '/tmp/input.txt' }] } } }
  ] } });
  Object.defineProperty(importInput, 'files', { configurable: true, value: [{ name: 'capture.har', size: harDocument.length, text: async () => harDocument }] });
  importInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => ui.state.data.collections.some((collection) => collection.name === 'capture'), { label: 'HAR file import UI' });
  const harCollection = ui.state.data.collections.find((collection) => collection.name === 'capture');
  assert.equal(harCollection.items[0].url, 'https://har-ui.example.test/items');
  assert.equal(harCollection.items[1].bodyData[0].filename, '/tmp/input.txt');
  assert.match(doc.querySelector('#toast').textContent, /path placeholder/);
  return importInput;
}

async function editGlobals(importInput, window, ui, doc) {
  const globalsDocument = JSON.stringify({ name: 'Imported Globals', _desktop_variable_scope: 'globals', values: [
    { key: 'baseUrl', value: 'https://globals.example.test', enabled: true }, { key: 'inactive', value: 'hidden', enabled: false }
  ] });
  Object.defineProperty(importInput, 'files', { configurable: true, value: [{ name: 'workspace.postgirl_globals.json', size: globalsDocument.length, text: async () => globalsDocument }] });
  importInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => ui.state.data.globals.some((item) => item.values.some((value) => value.key === 'baseUrl')), { label: 'Globals import UI' });
  assert.equal(doc.querySelector('#toast').textContent, 'Imported 2 Global variables');
  assert.equal(ui.state.data.environments.some((item) => item.name === 'Imported Globals'), false);
  doc.querySelector('#editGlobalsButton').click();
  await answerDialogTextarea(window, JSON.stringify({ baseUrl: 'https://edited.example.test', uiOnly: { value: 'local', enabled: true } }));
  await waitFor(() => ui.state.data.globals.some((item) => item.values.some((value) => value.key === 'uiOnly')), { label: 'Globals editor save UI' });
  assert.equal(ui.state.data.globals.find((item) => item.workspaceId === ui.state.data.activeWorkspaceId).values.find((item) => item.key === 'baseUrl').value, 'https://edited.example.test');
  const originalGlobalsCreateObjectURL = window.URL.createObjectURL; const originalGlobalsRevokeObjectURL = window.URL.revokeObjectURL;
  const originalGlobalsAnchorClick = window.HTMLAnchorElement.prototype.click;
  let globalsFilename = '';
  window.URL.createObjectURL = () => 'blob:globals-export'; window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () { globalsFilename = this.download; };
  try {
    doc.querySelector('#exportGlobalsButton').click();
    await waitFor(() => globalsFilename.endsWith('.postgirl_globals.json'), { label: 'Globals export UI' });
    assert.match(globalsFilename, /^.*\.postgirl_globals\.json$/);
  } finally {
    window.URL.createObjectURL = originalGlobalsCreateObjectURL; window.URL.revokeObjectURL = originalGlobalsRevokeObjectURL;
    window.HTMLAnchorElement.prototype.click = originalGlobalsAnchorClick;
  }
}

async function importBackup(importInput, window, doc, ui) {
  const dataDumpDocument = JSON.stringify({
    version: 1,
    collections: [{ info: { name: 'Data Backup UI' }, item: [{ name: 'status', request: { method: 'GET', url: 'https://backup-ui.example.test/status' } }] }],
    environments: [
      { name: 'Backup UI Dev', values: [{ key: 'apiHost', value: 'https://backup-ui.example.test', enabled: true }] },
      { name: 'My Workspace - globals', values: [{ key: 'migratedGlobal', value: 'from-environment' }] }
    ],
    globals: [{ name: 'Backup Globals', variableScope: 'globals', values: [{ key: 'backupGlobal', value: 'from-dump' }] }],
    headerPresets: [{ name: 'Unsupported preset' }]
  });
  Object.defineProperty(importInput, 'files', { configurable: true, value: [{ name: 'Backup.data_backup.json', size: dataDumpDocument.length, text: async () => dataDumpDocument }] });
  importInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => !doc.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'Data Backup unsupported-section confirmation' });
  assert.match(doc.querySelector('#dialogMessage').textContent, /Header presets: 1/);
  await confirmDialog(window);
  await waitFor(() => ui.state.data.collections.some((collection) => collection.name === 'Data Backup UI'), { label: 'Data Backup collection import UI' });
  assert.ok(ui.state.data.environments.some((environment) => environment.name === 'Backup UI Dev'));
  const backupGlobals = ui.state.data.globals.find((item) => item.workspaceId === ui.state.data.activeWorkspaceId).values;
  assert.equal(backupGlobals.find((item) => item.key === 'backupGlobal').value, 'from-dump');
  assert.equal(backupGlobals.find((item) => item.key === 'migratedGlobal').value, 'from-environment');
  assert.match(doc.querySelector('#toast').textContent, /skipped 1 unsupported item/);
  let oversizedHarRead = false;
  Object.defineProperty(importInput, 'files', { configurable: true, value: [{ name: 'large.har', size: 25 * 1024 * 1024 + 1, text: async () => { oversizedHarRead = true; return ''; } }] });
  importInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => doc.querySelector('#toast').textContent.includes('25 MiB import limit'), { label: 'oversized HAR import validation' });
  assert.equal(oversizedHarRead, false);
}

async function chooseMediaType(importInput, window, doc, ui) {
  const mediaChoiceSpec = JSON.stringify({
    openapi: '3.0.3', info: { title: 'Media choice UI' }, paths: {
      '/upload': { post: { requestBody: { content: {
        'application/json': { schema: { type: 'object', example: { selected: 'json' } } },
        'text/plain': { schema: { type: 'string', example: 'selected plain' } }
      } } } }
    }
  });
  Object.defineProperty(importInput, 'files', { configurable: true, value: [{ name: 'media-choice.json', size: mediaChoiceSpec.length, text: async () => mediaChoiceSpec }] });
  importInput.dispatchEvent(new window.Event('change'));
  await waitFor(() => !doc.querySelector('#openapiImportBackdrop').classList.contains('hidden'), { label: 'OpenAPI content type choice dialog' });
  const contentTypeSelect = doc.querySelector('#openapiContentTypeSelect');
  assert.deepEqual([...contentTypeSelect.options].map((option) => option.value), ['application/json', 'text/plain']);
  contentTypeSelect.value = 'text/plain';
  doc.querySelector('#openapiImportConfirm').click();
  await waitFor(() => ui.state.data.collections.some((collection) => collection.name === 'Media choice UI'), { label: 'OpenAPI selected content type import' });
  const mediaChoiceRequest = ui.state.data.collections.find((collection) => collection.name === 'Media choice UI').items[0];
  assert.equal(mediaChoiceRequest.headers['content-type'], 'text/plain');
  assert.equal(mediaChoiceRequest.body, 'selected plain');
}

async function manageSpecifications(doc, window, backend, ui) {
  const apiSpecYaml = 'openapi: 3.0.3\ninfo:\n  title: Managed API UI\n  version: 1.0.0\npaths:\n  /users:\n    get:\n      summary: List users\n';
  doc.querySelector('#apiSpecsButton').click();
  await waitFor(() => !doc.querySelector('#apiSpecBackdrop').classList.contains('hidden'), { label: 'API specification manager' });
  const apiSpecFile = doc.querySelector('#apiSpecFile');
  Object.defineProperty(apiSpecFile, 'files', { configurable: true, value: [{ name: 'too-large.yaml', size: 10 * 1024 * 1024 + 1, text: async () => '' }] });
  apiSpecFile.dispatchEvent(new window.Event('change'));
  assert.match(doc.querySelector('#toast').textContent, /limited to 10 MiB/);
  Object.defineProperty(apiSpecFile, 'files', { configurable: true, value: [{ name: 'managed-api.yaml', size: apiSpecYaml.length, text: async () => apiSpecYaml }] });
  doc.querySelector('#apiSpecImportButton').click(); apiSpecFile.dispatchEvent(new window.Event('change'));
  await waitFor(() => doc.querySelector('#apiSpecList').textContent.includes('Managed API UI'), { label: 'local API specification import UI' });
  assert.match(doc.querySelector('#apiSpecStatus').textContent, /1 specification/);
  doc.querySelector('.api-spec-actions button').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('API specification · Managed API UI'), { label: 'API specification source inspection' });
  assert.match(doc.querySelector('#responseSummary').textContent, /API specification · Managed API UI/);
  assert.match(doc.querySelector('#responseBody').textContent, /List users/);
  doc.querySelector('#apiSpecsButton').click();
  await waitFor(() => doc.querySelector('.api-spec-actions button:nth-child(2)'), { label: 'API specification manager reopen' });
  doc.querySelector('.api-spec-actions button:nth-child(2)').click();
  await waitFor(() => !doc.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'API specification source editor' });
  doc.querySelector('#dialogTextarea').value = `${apiSpecYaml}x-ui-edited: true\n`;
  doc.querySelector('#dialogForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => doc.querySelector('#toast').textContent.includes('saved locally'), { label: 'API specification source save' });
  const managedSpecId = (await api(backend.origin, '/api/specs')).specs[0].id;
  assert.match((await api(backend.origin, `/api/specs/${managedSpecId}`)).source, /x-ui-edited/);
  doc.querySelector('.api-spec-actions button:nth-child(3)').click();
  await waitFor(() => ui.state.data.collections.some((collection) => collection.apiSpecId === managedSpecId), { label: 'Collection generated from local API specification' });
  assert.equal((await api(backend.origin, `/api/specs/${managedSpecId}`)).collections.length, 1);
  doc.querySelector('#apiSpecsButton').click();
  await waitFor(() => doc.querySelector('.api-spec-actions button:last-child'), { label: 'linked API specification manager' });
  doc.querySelector('.api-spec-actions button:last-child').click();
  await waitFor(() => doc.querySelector('#apiSpecStatus').textContent === 'No API specifications in this workspace.', { label: 'API specification delete UI' });
  assert.deepEqual((await api(backend.origin, '/api/specs')).specs, []);
  const generatedFromSpec = (await api(backend.origin, '/api/state')).collections.find((collection) => collection.name === 'Managed API UI');
  assert.ok(generatedFromSpec);
  assert.equal(Object.hasOwn(generatedFromSpec, 'apiSpecId'), false);
  doc.querySelector('#apiSpecClose').click();
}

async function authorizeOAuth(doc, window, ui, remote) {
  doc.querySelector('#importCurlButton').click();
  await answerDialogTextarea(window, `curl -X POST -H 'X-Local: from curl' --data 'name=local' https://api.example.test/users`);
  await waitFor(() => ui.state.data.collections.some((collection) => collection.name === 'Imported cURL'), { label: 'cURL import UI' });
  assert.equal(doc.querySelector('#method').value, 'POST');
  assert.equal(doc.querySelector('#url').value, 'https://api.example.test/users');
  assert.equal(JSON.parse(doc.querySelector('#headers').value)['X-Local'], 'from curl');
  assert.equal(doc.querySelector('#body').value, 'name=local');
  doc.querySelector('#authType').value = 'oauth2code';
  doc.querySelector('#authType').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.ok(doc.querySelector('#oauthAuthorizeButton'));
  doc.querySelector('#authFields [data-key="authorizeUrl"]').value = 'https://identity.example/authorize';
  doc.querySelector('#authFields [data-key="tokenUrl"]').value = `${remote.origin}/oauth/token`;
  doc.querySelector('#authFields [data-key="clientId"]').value = 'client';
  assert.equal(doc.querySelector('#authFields [data-key="refreshToken"]').type, 'password');
  doc.querySelector('#authFields [data-key="accessToken"]').value = 'saved-pkce-token';
  assert.equal(ui.readRequest().auth.values.find((item) => item.key === 'accessToken').value, 'saved-pkce-token');
  doc.querySelector('#oauthAuthorizeButton').click();
  await waitFor(() => doc.querySelector('#authFields [data-key="accessToken"]').value === 'oauth-ui-token', { label: 'browser OAuth Authorization Code UI' }).catch((error) => {
    throw new Error(`${error.message}; oauthStatus=${doc.querySelector('#oauthStatus')?.textContent}; toast=${doc.querySelector('#toast').textContent}`);
  });
  assert.equal(doc.querySelector('#authFields [data-key="refreshToken"]').value, 'oauth-ui-refresh');
  doc.querySelector('#oauthRefreshButton').click();
  await waitFor(() => doc.querySelector('#authFields [data-key="accessToken"]').value === 'oauth-ui-refreshed-token', { label: 'OAuth refresh token UI' });
  assert.equal(doc.querySelector('#authFields [data-key="refreshToken"]').value, 'oauth-ui-rotated-refresh');
  ui.applyOAuthTokenUpdate({ accessToken: 'send-auto-access', refreshToken: 'send-auto-refresh', tokenType: 'Bearer', expiresAt: 1234 });
  assert.equal(doc.querySelector('#authFields [data-key="accessToken"]').value, 'send-auto-access');
  assert.equal(doc.querySelector('#authFields [data-key="refreshToken"]').value, 'send-auto-refresh');
  assert.equal(doc.querySelector('#authFields [data-key="expiresAt"]').value, '1234');
}

async function checkImportedRequest(doc, window, ui, remote) {
  doc.querySelector('#importCurlButton').click();
  await answerDialogTextarea(window, String.raw`curl --data-binary @C:\temp\body.bin https://api.example.test/upload`);
  await waitFor(() => ui.state.data.collections.filter((collection) => collection.name === 'Imported cURL').length === 2, { label: 'cURL file reference import UI' });
  assert.equal(doc.querySelector('#bodyMode').value, 'binary');
  assert.match(doc.querySelector('#binaryFileName').textContent, /C:\\temp\\body.bin/);
  assert.match(doc.querySelector('#responseBody').textContent, /file references need selection|was not read/);
  ui.state.data.history = [{ id: 'h', method: 'GET', url: remote.origin, request: { id: 'history' } }];
  ui.renderHistory(); assert.equal(doc.querySelectorAll('#historyList .history-entry').length, 1);
  ui.state.data.flows = [{ id: 'selected-flow', name: 'Selected', steps: [] }]; ui.state.selectedFlowId = 'selected-flow';
  ui.renderFlows(); assert.equal(doc.querySelector('#runFlowButton').disabled, false);
  ui.state.data.environments.push({ id: 'local-env', name: 'Local', values: [] }); ui.renderEnvironments();
  assert.ok([...doc.querySelector('#environmentSelect').options].some((option) => option.value === 'local-env'));
  const currentRequest = ui.state.currentRequest;
  ui.state.currentRequest = {
    importSource: { request: { auth: { type: 'oauth2', oauth2: [{ key: 'clientSecret', value: 'preserved' }] } } },
    importAuthUnsupported: true, importAuthInherited: true, importBodyUnsupported: true
  };
  const importedRequest = ui.readRequest();
  assert.deepEqual(importedRequest.importSource, ui.state.currentRequest.importSource);
  assert.equal(importedRequest.importAuthUnsupported, true);
  assert.equal(importedRequest.importAuthInherited, true);
  assert.equal(importedRequest.importBodyUnsupported, true);
  ui.state.currentRequest = currentRequest;
}

async function exerciseImports({ doc, window, ui, backend, remote }) {
  const importInput = await importYamlAndHar(doc, window, ui);
  await editGlobals(importInput, window, ui, doc);
  await importBackup(importInput, window, doc, ui);
  await chooseMediaType(importInput, window, doc, ui);
  await manageSpecifications(doc, window, backend, ui);
  await authorizeOAuth(doc, window, ui, remote);
  await checkImportedRequest(doc, window, ui, remote);
}

module.exports = { exerciseImports };
