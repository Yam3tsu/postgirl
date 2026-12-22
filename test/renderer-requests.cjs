const assert = require('node:assert/strict');
const { answerDialog, answerDialogTextarea, dispatchDrag, pause } = require('./renderer-fixtures.cjs');
const { api, waitFor } = require('./helpers.cjs');

async function createRequestInFolder(doc, window, remote, nativeFetch, backend) {
  doc.querySelector('#newCollectionButton').click();
  await answerDialog(window, 'UI Collection');
  await waitFor(() => doc.querySelector('#collectionList').textContent.includes('UI Collection'), { label: 'collection creation' });
  doc.querySelector('#newFolderButton').click();
  await answerDialog(window, 'User endpoints');
  await waitFor(() => [...doc.querySelector('#requestFolder').options].some((option) => option.textContent === 'User endpoints'), { label: 'folder creation' });
  const requestFolderId = doc.querySelector('#requestFolder').value;
  assert.ok(requestFolderId);
  const folderLabel = doc.querySelector('#collectionList .folder-name');
  assert.equal(folderLabel.textContent.trim(), 'User endpoints');
  const icon = folderLabel.querySelector('svg');
  assert.equal(icon.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  assert.equal(icon.getAttribute('fill'), 'none');
  assert.equal(icon.getAttribute('stroke'), 'currentColor');
  const outline = doc.querySelector('#newFolderButton #folderOutline');
  assert.ok(outline?.getAttribute('d'));
  assert.equal(doc.querySelector(icon.querySelector('use').getAttribute('href')), outline);
  assert.equal(icon.querySelector('path'), null);
  doc.querySelector('#newRequestButton').click();
  doc.querySelector('#requestNameInput').value = 'Form request';
  doc.querySelector('#method').value = 'POST';
  doc.querySelector('#url').value = `${remote.origin}/echo`;
  doc.querySelector('#queryRows [data-pair-key]').value = 'q';
  doc.querySelector('#queryRows [data-pair-value]').value = 'query value';
  doc.querySelector('#bodyMode').value = 'urlencoded';
  doc.querySelector('#bodyMode').dispatchEvent(new window.Event('change', { bubbles: true }));
  doc.querySelector('#bodyRows [data-pair-key]').value = 'name';
  doc.querySelector('#bodyRows [data-pair-value]').value = 'Ada Lovelace';
  doc.querySelector('#saveButton').click();
  await waitFor(() => doc.querySelector('#collectionList').textContent.includes('Form request'), { label: 'request save' });
  await waitFor(() => doc.querySelector('#toast').textContent === 'Request saved locally', { label: 'request save completion' });
  assert.equal(doc.querySelector('#requestFolder').value, requestFolderId);
  assert.ok([...doc.querySelectorAll('#collectionList .request-item')].some((row) => row.textContent.includes('Form request')));
  const folderState = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  const savedFolder = folderState.collections.find((item) => item.name === 'UI Collection').items[0];
  assert.equal(savedFolder.id, requestFolderId);
  assert.equal(savedFolder.item[0].name, 'Form request');
  return requestFolderId;
}

async function duplicateRequest(ui, doc, nativeFetch, backend, requestFolderId) {
  const originalRequestId = ui.state.selectedRequestId;
  doc.querySelector('#bodyRows [data-pair-value]').value = 'Unsaved edit';
  doc.querySelector('#duplicateRequestButton').click();
  await waitFor(() => doc.querySelector('#toast').textContent === 'Request duplicated locally', { label: 'request duplicate completion' });
  const duplicatedRequestId = ui.state.selectedRequestId;
  assert.notEqual(duplicatedRequestId, originalRequestId);
  const duplicateState = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  const duplicated = duplicateState.collections.find((item) => item.name === 'UI Collection').items[0].item[1];
  assert.equal(duplicated.id, duplicatedRequestId);
  assert.equal(duplicated.name, 'Copy of Form request');
  assert.equal(duplicated.method, 'POST');
  assert.equal(duplicated.bodyData[0].value, 'Ada Lovelace');
  assert.equal(duplicateState.collections.find((item) => item.name === 'UI Collection').items[0].id, requestFolderId);
  await api(backend.origin, `/api/requests/${ui.state.selectedCollectionId}/${duplicatedRequestId}`, { method: 'DELETE' });
  const originalRow = [...doc.querySelectorAll('#collectionList .request-item')].find((row) => row.textContent.includes('Form request'));
  originalRow.click();
  await waitFor(() => ui.state.selectedRequestId === originalRequestId, { label: 'restore source request selection after duplicate test' });
}

async function moveRequests({ doc, nativeFetch, backend, ui, requestFolderId, window }) {
  const transfer = { value: '', effectAllowed: '', setData(_type, value) { this.value = value; }, getData() { return this.value; } };
  let requestRow = doc.querySelector('#collectionList .request-item');
  dispatchDrag(requestRow, 'dragstart', transfer);
  dispatchDrag(requestRow.closest('.collection'), 'drop', transfer);
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    const items = latest.collections.find((item) => item.name === 'UI Collection')?.items || [];
    return items.some((item) => item.name === 'Form request');
  }, { label: 'drag request to collection root' });
  await waitFor(() => ui.state.selectedFolderId === null && doc.querySelector('#requestFolder').value === '', { label: 'root drop applied in editor' });
  requestRow = doc.querySelector('#collectionList .request-item');
  dispatchDrag(requestRow, 'dragstart', transfer);
  dispatchDrag(doc.querySelector('#collectionList .folder-name'), 'drop', transfer);
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    const collection = latest.collections.find((item) => item.name === 'UI Collection');
    return collection.items[0]?.item?.some((item) => item.name === 'Form request');
  }, { label: 'drag request into folder' });
  await waitFor(() => ui.state.selectedFolderId === requestFolderId && doc.querySelector('#requestFolder').value === requestFolderId, { label: 'folder drop applied in editor' });
  doc.querySelector('#newCollectionButton').click();
  await answerDialog(window, 'Cross collection target');
  await waitFor(() => ui.state.selectedRequestId === null && ui.state.data.collections.some((item) =>
    item.name === 'Cross collection target' && item.id === ui.state.selectedCollectionId), { label: 'cross-collection target creation' });
  const sourceGroup = [...doc.querySelectorAll('#collectionList .collection')].find((node) => node.querySelector('.collection-name').textContent === 'UI Collection');
  const targetGroup = [...doc.querySelectorAll('#collectionList .collection')].find((node) => node.querySelector('.collection-name').textContent === 'Cross collection target');
  requestRow = [...sourceGroup.querySelectorAll('.request-item')].find((node) => node.textContent.includes('Form request'));
  dispatchDrag(requestRow, 'dragstart', transfer);
  dispatchDrag(targetGroup.querySelector('.collection-head'), 'drop', transfer);
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    const source = latest.collections.find((item) => item.name === 'UI Collection');
    const target = latest.collections.find((item) => item.name === 'Cross collection target');
    return !source.items[0]?.item?.some((item) => item.name === 'Form request') && target.items.some((item) => item.name === 'Form request');
  }, { label: 'drag request across collections' });
  await waitFor(() => {
    const target = [...doc.querySelectorAll('#collectionList .collection')].find((node) => node.querySelector('.collection-name').textContent === 'Cross collection target');
    return target?.querySelector('.request-item')?.textContent.includes('Form request');
  }, { label: 'cross-collection renderer refresh' });
  const updatedTargetGroup = [...doc.querySelectorAll('#collectionList .collection')].find((node) => node.querySelector('.collection-name').textContent === 'Cross collection target');
  [...updatedTargetGroup.querySelectorAll('.request-item')].find((node) => node.textContent.includes('Form request')).click();
}

async function editMockExamples(doc, window, nativeFetch, backend, ui) {
  doc.querySelector('.tab[data-tab="mock"]').click();
  doc.querySelector('#addMockExampleButton').click();
  await answerDialog(window, 'UI alternate');
  await waitFor(() => [...doc.querySelector('#mockExampleSelect').options].some((option) => option.textContent === 'UI alternate'), { label: 'mock example creation' });
  doc.querySelector('#mockStatus').value = '202';
  doc.querySelector('#mockHeaders').value = JSON.stringify({ 'content-type': 'text/plain' });
  doc.querySelector('#mockBody').value = 'alternate response';
  doc.querySelector('#saveButton').click();
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    const saved = latest.collections.find((item) => item.name === 'Cross collection target')?.items.find((item) => item.name === 'Form request');
    return saved?.mock?.examples?.length === 2 && saved.mock.examples.some((example) => example.name === 'UI alternate');
  }, { label: 'mock examples saved' });
  assert.match(doc.querySelector('#mockUrl').textContent, /example=/);
  assert.ok(doc.querySelector('#mockUrl').textContent.includes(`/mock/collection/${ui.state.selectedCollectionId}/`));
  assert.match(doc.querySelector('label[for="mockMatch"] .hint').textContent, /\[\*\]/);
  const exampleSelect = doc.querySelector('#mockExampleSelect');
  const alternateExampleId = exampleSelect.value;
  exampleSelect.value = [...exampleSelect.options].find((option) => option.textContent !== 'UI alternate').value;
  exampleSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(doc.querySelector('#mockStatus').value, '200');
  exampleSelect.value = alternateExampleId;
  exampleSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(doc.querySelector('#mockBody').value, 'alternate response');
  assert.match(doc.querySelector('label[for="mockMatch"] .hint').textContent, /\{all:value\}.*\{none:value\}/);
  doc.querySelector('#mockMatch').value = JSON.stringify({ regex: { body: '(invoice+)+' } });
  assert.throws(() => ui.readMockFields(ui.state.currentRequest.mock), /safe pattern/);
  doc.querySelector('#mockMatch').value = JSON.stringify({ jsonPath: { '$.items[*].sku': { any: 'SKU-9' } } });
  assert.throws(() => ui.readMockFields(ui.state.currentRequest.mock), /Mock JSONPath rules/);
  doc.querySelector('#mockMatch').value = JSON.stringify({
    headers: { 'x-tenant': 'blue' }, body: { kind: 'invoice' }, jsonPath: {
      '$.metadata.state': 'ready', '$.items[*].sku': { all: 'SKU-9' }, '$.items[*].blocked': { none: 'true' }
    },
    regex: { headers: { 'x-tenant': '^blue-[A-Z]{1,4}$' }, body: '^\\{"kind":"invoice"\\}$' }
  });
  doc.querySelector('#saveButton').click();
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    const saved = latest.collections.find((item) => item.name === 'Cross collection target')?.items.find((item) => item.name === 'Form request');
    return saved?.mock?.match?.headers?.['x-tenant'] === 'blue' && saved.mock.match.body.kind === 'invoice'
      && saved.mock.match.jsonPath['$.metadata.state'] === 'ready'
      && saved.mock.match.jsonPath['$.items[*].sku'].all === 'SKU-9'
      && saved.mock.match.jsonPath['$.items[*].blocked'].none === 'true'
      && saved.mock.match.regex.headers['x-tenant'] === '^blue-[A-Z]{1,4}$';
  }, { label: 'mock criteria save' });
  doc.querySelector('#deleteMockExampleButton').click();
  assert.equal(exampleSelect.options.length, 1);
  assert.equal(doc.querySelector('#deleteMockExampleButton').disabled, true);
  ui.deleteMockExample();
  doc.querySelector('#saveButton').click();
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    const saved = latest.collections.find((item) => item.name === 'Cross collection target')?.items.find((item) => item.name === 'Form request');
    return saved?.mock?.examples?.length === 1;
  }, { label: 'mock example delete' });
}

async function updateFolderAndVariables(doc, window, remote, nativeFetch, backend) {
  doc.querySelector('.folder-menu').click();
  await answerDialog(window, 'rename');
  await answerDialog(window, 'User collection');
  await waitFor(() => doc.querySelector('#collectionList .folder-name').textContent.includes('User collection'), { label: 'folder rename' });
  assert.equal(doc.querySelector('#collectionList .folder-name').title, 'User collection');
  assert.equal(doc.querySelectorAll('#collectionList .folder-name svg use[href="#folderOutline"]').length, 1);
  assert.equal(doc.querySelectorAll('#folderOutline').length, 1);
  const relocatedRequest = [...doc.querySelectorAll('#collectionList .request-item')].find((node) => node.textContent.includes('Form request'));
  relocatedRequest.click();
  doc.querySelector('#editCollectionVariablesButton').click();
  await answerDialogTextarea(window, JSON.stringify({ apiBase: remote.origin, scope: 'collection' }));
  await waitFor(() => doc.querySelector('#toast').textContent === 'Collection variables saved locally', { label: 'Collection variable editor' });
  doc.querySelector('#url').value = '{{apiBase}}/echo';
  doc.querySelector('#saveButton').click();
  await waitFor(async () => {
    const latest = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    return latest.collections.find((item) => item.name === 'Cross collection target')?.items.some((item) => item.url === '{{apiBase}}/echo');
  }, { label: 'save request using a Collection variable' });
}

async function sendWithEnvironment(doc, window, nativeFetch, backend) {
  doc.querySelector('#newEnvironmentButton').click();
  await answerDialog(window, 'UI Environment');
  await waitFor(() => [...doc.querySelector('#environmentSelect').options].some((option) => option.textContent === 'UI Environment'), { label: 'environment creation' });
  const environmentOption = [...doc.querySelector('#environmentSelect').options].find((option) => option.textContent === 'UI Environment');
  doc.querySelector('#environmentSelect').value = environmentOption.value;
  doc.querySelector('#environmentSelect').dispatchEvent(new window.Event('change', { bubbles: true }));
  for (let attempt = 0; attempt < 100; attempt++) {
    const stateResponse = await nativeFetch(new URL('/api/state', backend.origin));
    if ((await stateResponse.json()).activeEnvironmentId === environmentOption.value) break;
    await pause(10);
  }
  doc.querySelector('#editEnvironmentButton').click();
  await answerDialog(window, '{"tag":"green","flag":"yes"}');
  await waitFor(() => doc.querySelector('#toast').textContent === 'Environment saved locally', { label: 'environment edit' });
  doc.querySelector('#tests').value = "pm.test('response status', () => pm.expect(pm.response.code).to.eql(200));";
  doc.querySelector('#sendButton').click();
  await waitFor(() => doc.querySelector('#sendButton').textContent === 'Sending…', { label: 'request send start' });
  await waitFor(() => doc.querySelector('#sendButton').textContent === 'Send' && doc.querySelector('#responseMeta').textContent.includes('200'), { label: 'request send completion' });
  assert.ok(doc.querySelector('#responseMeta').textContent.includes('200'));
  assert.match(doc.querySelector('#responseBody').textContent, /q=query\+value/);
  doc.querySelector('[data-response-tab="headers"]').click();
  assert.match(doc.querySelector('#responseBody').textContent, /content-type/);
  doc.querySelector('[data-response-tab="cookies"]').click();
  assert.match(doc.querySelector('#responseBody').textContent, /session=ui/);
  doc.querySelector('[data-response-tab="tests"]').click();
  assert.match(doc.querySelector('#testResults').textContent, /response status/);
  doc.querySelector('[data-response-tab="body"]').click();
  const response = JSON.parse(doc.querySelector('#responseBody').textContent);
  assert.match(response.url, /q=query\+value/);
  assert.equal(response.type, 'application/x-www-form-urlencoded');
  assert.equal(response.body, 'name=Ada+Lovelace');
  return environmentOption;
}

async function exerciseRequests({ doc, window, ui, backend, remote, nativeFetch }) {
  const requestFolderId = await createRequestInFolder(doc, window, remote, nativeFetch, backend);
  await duplicateRequest(ui, doc, nativeFetch, backend, requestFolderId);
  await moveRequests({ doc, nativeFetch, backend, ui, requestFolderId, window });
  await editMockExamples(doc, window, nativeFetch, backend, ui);
  await updateFolderAndVariables(doc, window, remote, nativeFetch, backend);
  const environmentOption = await sendWithEnvironment(doc, window, nativeFetch, backend);
  return environmentOption;
}

module.exports = { exerciseRequests };
