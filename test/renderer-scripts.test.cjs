const test = require('node:test');
const assert = require('node:assert/strict');
const { editor } = require('./renderer-editor.cjs');
const { withBackend, api, startHttpServer, waitFor } = require('./helpers.cjs');

async function checkHeaderPresets(select, click, submit, shown) {
  select('#headers').value = '{"Accept":"text/plain","X-Added":"from-preset"}';
  click('#newPreset');
  select('#presetName').value = 'Test preset';
  submit('#presetForm');
  await waitFor(() => select('#headerPreset').value);
  select('#headers').value = '{"accept":"application/json"}';
  click('#applyPreset');
  await waitFor(() => select('#headers').value.includes('from-preset'));
  assert.deepEqual(JSON.parse(select('#headers').value), { accept: 'application/json', 'X-Added': 'from-preset' });
  click('#editPreset');
  await waitFor(() => shown('#presetBackdrop'));
  select('#presetName').value = 'Renamed';
  submit('#presetForm');
  await waitFor(() => select('#headerPreset').textContent.includes('Renamed'));
  click('#removePreset');
  submit('#dialogForm');
  await waitFor(() => select('#headerPreset').options.length === 1);
  assert.ok(select('#applyPreset').disabled);
}

async function checkPerformanceBreakdown(click, select, window, submit, shown) {
  click('#performanceButton');
  select('#performanceDuration').value = '1';
  select('#performanceMaxUsers').value = '1';
  select('#performanceMaxUsers').dispatchEvent(new window.Event('input'));
  select('#performanceScope').value = 'collection';
  select('#performanceScope').dispatchEvent(new window.Event('change'));
  const choices = window.document.querySelectorAll('#performanceRequests input');
  assert.equal(choices.length, 2);
  choices[0].checked = false;
  submit('#performanceForm');
  assert.match(select('#toast').textContent, /Choose between 1 and 100/);
  choices.forEach((choice) => { choice.checked = true; });
  submit('#performanceForm');
  await waitFor(() => shown('#performanceBreakdown'), { timeoutMs: 6000, label: 'performance results' });
  assert.equal(window.document.querySelectorAll('#performanceBreakdown tbody tr').length, 2);
  click('#performanceHistoryButton');
  await waitFor(() => select('#performanceHistoryList .performance-history-actions button'));
  click('#performanceHistoryList .performance-history-actions button');
  assert.match(select('#performanceBreakdown').textContent, /GET one.*GET two/);
  click('#sendButton');
  await waitFor(() => !shown('#performanceBreakdown'));
}

test('Scripts editor persists scoped edits, shows skips and runs, and reopens per-request Performance metrics', async (t) => {
  const { backend } = await withBackend(t);
  const local = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ value: req.headers['x-added'] }));
  });
  t.after(() => local.close());
  const post = (route, body) => api(backend.origin, '/api/' + route, { body });
  const collectionId = (await post('collections', { name: 'Group' })).id;
  const folderId = (await post('folders', { collectionId, name: 'Nested' })).id;
  for (const id of ['one', 'two']) await post('requests', { collectionId, folderId, request: {
    id, name: id, method: 'GET', url: local.origin + '/' + id, preRequest: 'pm.variables.set("v",1)'
  } });
  const { window, $: select, click } = await editor(t, backend);
  const submit = (selector) => select(selector).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  const shown = (selector) => !select(selector).classList.contains('hidden');
  await waitFor(() => select('#preRequest').value.includes('variables'), { label: 'loaded saved script' });
  await checkHeaderPresets(select, click, submit, shown);
  click('[data-tab="scripts"]');
  assert.equal(window.document.querySelectorAll('#scriptParents button').length, 2);
  click('#scriptParents button:first-child');
  assert.match(select('#sharedScriptsTitle').textContent, /Group/);
  select('#sharedPreRequest').value = "pm.request.headers.upsert({key:'X-Added',value:'added'})";
  submit('#sharedScriptsForm');
  await waitFor(() => select('#scriptParents button:first-child').textContent.includes('Edit'));
  click('#scriptParents button:last-child');
  select('#sharedTests').value = "pm.test('folder', () => pm.response.to.have.jsonBody('value','added'))";
  submit('#sharedScriptsForm');
  await waitFor(() => select('#scriptParents button:last-child').textContent.includes('Edit'));
  click('#scriptParents button:last-child');
  assert.match(select('#sharedTests').value, /jsonBody/);
  click('#sharedScriptsCancel');
  select('#preRequest').value = "pm.test.skip('future'); pm.execution.skipRequest()";
  click('#sendButton');
  await waitFor(() => select('#responseSummary').textContent.includes('skipped'));
  assert.match(select('#testResults').textContent, /SKIP future/);
  select('#preRequest').value = "pm.test.skip('later')";
  select('#tests').value = "pm.test('request', () => pm.response.to.have.status(400))";
  click('#saveButton');
  await waitFor(() => select('#toast').textContent.includes('Request saved'));
  const items = (await api(backend.origin, '/api/state')).collections[0].items[0].item;
  assert.deepEqual(items.map((item) => item.id), ['one', 'two']);
  assert.equal(items[0].preRequest, "pm.test.skip('later')");
  click('#sendButton');
  await waitFor(() => select('#testResults').textContent.includes('✓ folder'));
  assert.match(select('#testResults').textContent, /× request/);
  click('#runButton');
  await waitFor(() => shown('#dialogBackdrop'));
  submit('#dialogForm');
  await waitFor(() => shown('#runnerBackdrop'));
  click('#runnerStopOnFailure');
  submit('#runnerForm');
  await waitFor(() => select('#responseSummary').textContent.includes('Run stopped'));
  assert.match(select('#responseBody').textContent, /SKIP later/);
  click('#runnerHistoryButton');
  await waitFor(() => select('#runnerHistoryList article'));
  assert.match(select('#runnerHistoryList').textContent, /1 passed · 1 failed · 1 skipped/);
  click('#runnerHistoryList button:last-child');
  await waitFor(() => select('#runnerHistoryList').textContent.includes('No saved'));
  click('#runnerHistoryClose');
  await checkPerformanceBreakdown(click, select, window, submit, shown);
});

test('switching authentication schemes resets the form and restores scheme defaults', async t => {
  const { backend } = await withBackend(t);
  const { window, $ } = await editor(t, backend);
  const type = $('#authType');
  const field = key => $('#authFields [data-key="' + key + '"]');
  const change = value => {
    type.value = value;
    type.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  change('digest');
  assert.equal(field('algorithm').value, 'MD5');
  assert.equal(field('qop').value, '');
  field('algorithm').value = 'SHA-256';
  change('jwt');
  assert.equal(field('algorithm').value, 'HS256');
  assert.equal(field('header').value, '{}');
  assert.equal(field('addTokenTo').value, 'header');
  assert.equal(field('secret').type, 'password');
  assert.equal(field('qop'), null);
  change('hawk');
  assert.equal(field('algorithm').value, 'sha256');
  change('oauth1');
  assert.equal(field('signatureMethod').value, 'HMAC-SHA1');
  change('oauth2');
  assert.equal(field('clientAuth').value, 'basic');
  change('none');
  assert.equal($('#authFields').childElementCount, 0);
});
