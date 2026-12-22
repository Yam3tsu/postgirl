const assert = require('node:assert/strict');
const { answerDialog, answerDialogTextarea, confirmDialog } = require('./renderer-fixtures.cjs');
const { waitFor } = require('./helpers.cjs');

async function switchWorkspaces(nativeFetch, backend, doc, window) {
  const firstWorkspaceState = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  const firstWorkspaceId = firstWorkspaceState.activeWorkspaceId;
  doc.querySelector('#newWorkspaceButton').click();
  await answerDialog(window, 'UI Workspace');
  await waitFor(() => doc.querySelector('#workspaceSelect').value !== firstWorkspaceId, { label: 'workspace creation and switch' });
  assert.match(doc.querySelector('#collectionList').textContent, /Create a collection/);
  doc.querySelector('#newCollectionButton').click();
  await answerDialog(window, 'Workspace collection');
  await waitFor(() => doc.querySelector('#collectionList').textContent.includes('Workspace collection'), { label: 'workspace collection creation' });
  const secondWorkspaceId = doc.querySelector('#workspaceSelect').value;
  doc.querySelector('#manageWorkspaceButton').click();
  await answerDialog(window, 'rename');
  await answerDialog(window, 'UI Workspace Renamed');
  await waitFor(() => [...doc.querySelector('#workspaceSelect').options].some((option) => option.textContent === 'UI Workspace Renamed'), { label: 'workspace rename' });
  doc.querySelector('#workspaceSelect').value = firstWorkspaceId;
  doc.querySelector('#workspaceSelect').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('#workspaceSelect').value === firstWorkspaceId && !doc.querySelector('#collectionList').textContent.includes('Workspace collection'), { label: 'workspace data switch' });
  const allWorkspaces = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  assert.equal(allWorkspaces.collections.some((item) => item.name === 'Workspace collection'), false);
  doc.querySelector('#workspaceSelect').value = secondWorkspaceId;
  doc.querySelector('#workspaceSelect').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(async () => {
    const active = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
    return active.activeWorkspaceId === secondWorkspaceId && doc.querySelector('#collectionList').textContent.includes('Workspace collection');
  }, { label: 'switch to workspace before delete' });
  doc.querySelector('#manageWorkspaceButton').click();
  await answerDialog(window, 'delete');
  await confirmDialog(window);
  await waitFor(() => doc.querySelector('#workspaceSelect').value === firstWorkspaceId && doc.querySelector('#workspaceSelect').options.length === 1, { label: 'workspace deletion' });
  const remaining = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  assert.deepEqual(remaining.workspaces.map((item) => item.id), [firstWorkspaceId]);

}

async function restoreLocalBackup(nativeFetch, backend, window, doc) {
  const stateBeforeBackup = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  const localBackupCreateObjectURL = window.URL.createObjectURL; const localBackupRevokeObjectURL = window.URL.revokeObjectURL;
  const localBackupAnchorClick = window.HTMLAnchorElement.prototype.click;
  const downloadedBackup = {};
  window.URL.createObjectURL = (blob) => { downloadedBackup.blob = blob; return 'blob:local-backup'; };
  window.URL.revokeObjectURL = (url) => { downloadedBackup.revoked = url; };
  window.HTMLAnchorElement.prototype.click = function () { downloadedBackup.filename = this.download; };
  try {
    doc.querySelector('#exportBackupButton').click();
    await answerDialog(window, 'backup-passphrase-for-ui-test');
    await waitFor(() => doc.querySelector('#toast').textContent.includes('Encrypted local backup exported'), { label: 'encrypted backup export UI' });
    assert.match(downloadedBackup.filename, /^postgirl-backup-.*\.json$/);
    const backupEnvelopeText = await downloadedBackup.blob.text();
    assert.doesNotMatch(backupEnvelopeText, /UI Workspace Renamed|backup-passphrase-for-ui-test/);

    doc.querySelector('#newWorkspaceButton').click();
    await answerDialog(window, 'Workspace created after snapshot');
    await waitFor(() => doc.querySelector('#workspaceSelect').options.length === stateBeforeBackup.workspaces.length + 1, { label: 'workspace after backup snapshot' });

    const backupFileInput = doc.querySelector('#backupFile');
    Object.defineProperty(backupFileInput, 'files', { configurable: true, value: [{ name: 'local-backup.json', size: downloadedBackup.blob.size, text: () => downloadedBackup.blob.text() }] });
    doc.querySelector('#importBackupButton').click();
    backupFileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    await answerDialog(window, 'backup-passphrase-for-ui-test');
    await confirmDialog(window);
    await waitFor(() => doc.querySelector('#workspaceSelect').options.length === stateBeforeBackup.workspaces.length
      && doc.querySelector('#workspaceSelect').value === stateBeforeBackup.activeWorkspaceId, { label: 'restored workspace snapshot UI' });
    assert.equal((await nativeFetch(new URL('/api/state', backend.origin))).ok, true);
    assert.equal(downloadedBackup.revoked, 'blob:local-backup');
  } finally {
    window.URL.createObjectURL = localBackupCreateObjectURL; window.URL.revokeObjectURL = localBackupRevokeObjectURL;
    window.HTMLAnchorElement.prototype.click = localBackupAnchorClick;
  }
}

async function manageCookies(doc, ui, remote, window) {
  const disableCookies = doc.querySelector('#disableCookies');
  disableCookies.checked = true;
  assert.equal(ui.readRequest().disableCookies, true);
  disableCookies.checked = false;
  doc.querySelector('#manageCookiesButton').click();
  await waitFor(() => !doc.querySelector('#cookieBackdrop').classList.contains('hidden'), { label: 'cookie manager opens' });
  await waitFor(() => doc.querySelector('#cookieStatus').textContent.includes('cookie(s) stored locally'), { label: 'cookie manager loads local jar' });
  assert.match(doc.querySelector('#cookieList').textContent, /No Cookies available/);
  doc.querySelector('#cookieUrl').value = `${remote.origin}/account`;
  doc.querySelector('#cookieName').value = 'ui-session';
  doc.querySelector('#cookieValue').value = 'cookie-ui-value';
  doc.querySelector('#cookiePath').value = '/';
  doc.querySelector('#cookieHttpOnly').checked = true;
  doc.querySelector('#cookieForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => doc.querySelector('#cookieList').textContent.includes('cookie-ui-value'), { label: 'cookie manager creates cookie' });
  doc.querySelector('[data-cookie-action="edit"]').click();
  assert.equal(doc.querySelector('#cookieName').disabled, true);
  doc.querySelector('#cookieValue').value = 'cookie-ui-updated';
  doc.querySelector('#cookieForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => doc.querySelector('#cookieList').textContent.includes('cookie-ui-updated'), { label: 'cookie manager edits cookie' });
  doc.querySelector('[data-cookie-action="delete"]').click();
  await waitFor(() => doc.querySelector('#cookieList').textContent.includes('No Cookies available'), { label: 'cookie manager deletes cookie' });
  doc.querySelector('#cookieClose').click();
  assert.equal(doc.querySelector('#cookieBackdrop').classList.contains('hidden'), true);
}

async function copySnippets(doc, remote, window) {
  doc.querySelector('#method').value = 'POST';
  doc.querySelector('#url').value = `${remote.origin}/snippet?existing=1`;
  doc.querySelector('#headers').value = JSON.stringify({ 'x-label': "O'Reilly" });
  doc.querySelector('#bodyMode').value = 'raw';
  doc.querySelector('#body').value = '{"ready":true}';
  doc.querySelector('#disableCookies').checked = true;
  let copiedSnippet = '';
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { copiedSnippet = value; } } });
  doc.querySelector('#codeSnippetButton').click();
  await waitFor(() => !doc.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'cURL snippet preview' });
  const generatedSnippet = doc.querySelector('#dialogTextarea').value;
  assert.match(generatedSnippet, /curl/);
  assert.match(generatedSnippet, /existing=1/);
  assert.ok(generatedSnippet.includes("O'\\''Reilly"));
  await answerDialogTextarea(window, generatedSnippet);
  await waitFor(() => doc.querySelector('#toast').textContent === 'cURL snippet copied', { label: 'copy generated cURL snippet' });
  assert.equal(copiedSnippet, generatedSnippet);
  doc.querySelector('#codeSnippetTarget').value = 'curl.powershell';
  doc.querySelector('#codeSnippetButton').click();
  await waitFor(() => !doc.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'PowerShell cURL snippet preview' });
  assert.match(doc.querySelector('#dialogTitle').textContent, /PowerShell/);
  assert.match(doc.querySelector('#dialogTextarea').value, /^& curl\.exe /);
  doc.querySelector('#dialogCancel').click();
  await waitFor(() => doc.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'close PowerShell snippet preview' });
  doc.querySelector('#codeSnippetTarget').value = 'python.requests';
  doc.querySelector('#codeSnippetButton').click();
  await waitFor(() => !doc.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'Python Requests snippet preview' });
  const pythonSnippet = doc.querySelector('#dialogTextarea').value;
  assert.match(doc.querySelector('#dialogTitle').textContent, /Python · Requests/);
  assert.match(pythonSnippet, /^import requests/m);
  assert.match(pythonSnippet, /existing=1/);
  await answerDialogTextarea(window, pythonSnippet);
  await waitFor(() => doc.querySelector('#toast').textContent === 'Python snippet copied', { label: 'copy Python snippet' });
  assert.equal(copiedSnippet, pythonSnippet);
}

async function exerciseWorkspacesAndTools({ doc, window, ui, backend, remote, nativeFetch }) {
  await switchWorkspaces(nativeFetch, backend, doc, window);
  await restoreLocalBackup(nativeFetch, backend, window, doc);
  await manageCookies(doc, ui, remote, window);
  await copySnippets(doc, remote, window);
}

module.exports = { exerciseWorkspacesAndTools };
