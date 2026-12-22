const assert = require('node:assert/strict');
const { answerDialog, confirmDialog, pause } = require('./renderer-fixtures.cjs');
const { api, waitFor } = require('./helpers.cjs');

async function runSelection({ ui, nativeFetch, backend, remote, doc, window }) {
  const runnerCollectionId = ui.state.selectedCollectionId;
  await nativeFetch(new URL('/api/requests', backend.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    collectionId: runnerCollectionId,
    request: { id: 'runner-ui-unselected', name: 'Skipped by runner selection', method: 'GET', url: `${remote.origin}/runner-unselected` }
  }) });
  ui.state.data = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  const runnerSaved = ui.state.data.collections.find((item) => item.id === runnerCollectionId);
  assert.equal(ui.allRequests(runnerSaved).length, 2);
  doc.querySelector('#runButton').click();
  await answerDialog(window, '[{"iteration":"one"},{"iteration":"two"}]');
  await waitFor(() => !doc.querySelector('#runnerBackdrop').classList.contains('hidden'), { label: 'runner subset options' });
  const runnerChecks = [...doc.querySelectorAll('#runnerRequestList [data-request-id]')];
  assert.equal(runnerChecks.length, 2);
  const runnerOrder = () => [...doc.querySelectorAll('#runnerRequestList .runner-request')].map((row) => row.querySelector('span:last-child').textContent);
  const originalRunnerOrder = runnerOrder();
  doc.querySelector('#runnerRequestList [data-runner-action="move-down"]').click();
  assert.deepEqual(runnerOrder(), [...originalRunnerOrder].reverse());
  doc.querySelectorAll('#runnerRequestList [data-runner-action="move-up"]')[1].click();
  assert.deepEqual(runnerOrder(), originalRunnerOrder);
  doc.querySelector('#runnerSelectAll').checked = false;
  doc.querySelector('#runnerSelectAll').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.ok(runnerChecks.every((input) => !input.checked));
  doc.querySelector('#runnerSelectAll').checked = true;
  doc.querySelector('#runnerSelectAll').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.ok(runnerChecks.every((input) => input.checked));
  const skippedCheckbox = runnerChecks.find((input) => input.dataset.requestId === 'runner-ui-unselected');
  skippedCheckbox.checked = false;
  doc.querySelector('#runnerRequestList').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(doc.querySelector('#runnerSelectAll').indeterminate, true);
  const selectedCheckbox = runnerChecks.find((input) => input.dataset.requestId !== 'runner-ui-unselected');
  selectedCheckbox.checked = false;
  doc.querySelector('#runnerForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  assert.match(doc.querySelector('#toast').textContent, /Select at least one/);
  selectedCheckbox.checked = true;
  doc.querySelector('#runnerRequestList').dispatchEvent(new window.Event('change', { bubbles: true }));
  doc.querySelector('#runnerDelay').value = '-1';
  doc.querySelector('#runnerForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  assert.match(doc.querySelector('#toast').textContent, /Runner delay/);
  doc.querySelector('#runnerDelay').value = '1';
  doc.querySelector('#runnerForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await pause();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('Run complete · 2 iterations'), { label: 'collection runner UI' });
  assert.match(doc.querySelector('#responseSummary').textContent, /· 2 requests/);
  assert.equal(doc.querySelector('#exportRunnerReportButton').classList.contains('hidden'), false);
  return { selectedCheckbox, runnerCollectionId };
}

async function downloadReport(window, doc, selectedCheckbox) {
  const backupCreateObjectURL = window.URL.createObjectURL; const backupRevokeObjectURL = window.URL.revokeObjectURL;
  const backupAnchorClick = window.HTMLAnchorElement.prototype.click;
  const downloaded = {};
  window.URL.createObjectURL = (blob) => { downloaded.blob = blob; return 'blob:runner-report'; };
  window.URL.revokeObjectURL = (url) => { downloaded.revoked = url; };
  window.HTMLAnchorElement.prototype.click = function () { downloaded.filename = this.download; downloaded.href = this.href; };
  try {
    doc.querySelector('#exportRunnerReportButton').click();
    const exportedReport = JSON.parse(await downloaded.blob.text());
    assert.deepEqual(exportedReport.selectedRequestIds, [selectedCheckbox.dataset.requestId]);
    assert.equal(exportedReport.delayMs, 1);
    assert.equal(exportedReport.results.length, 2);
    assert.match(downloaded.filename, /_run_.*\.json$/);
    assert.equal(downloaded.revoked, 'blob:runner-report');
  } finally {
    window.URL.createObjectURL = backupCreateObjectURL; window.URL.revokeObjectURL = backupRevokeObjectURL;
    window.HTMLAnchorElement.prototype.click = backupAnchorClick;
  }
  assert.doesNotMatch(doc.querySelector('#responseBody').textContent, /Skipped by runner selection/);
  assert.match(doc.querySelector('#responseBody').textContent, /iteration 1/);
  assert.match(doc.querySelector('#responseBody').textContent, /iteration 2/);
}

async function pauseAndStopRunner({ nativeFetch, backend, runnerCollectionId, remote, ui, doc, window, observed }) {
  await nativeFetch(new URL('/api/requests', backend.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    collectionId: runnerCollectionId,
    request: { id: 'runner-ui-slow', name: 'Slow runner request', method: 'GET', url: `${remote.origin}/runner-slow` }
  }) });
  ui.state.data = await (await nativeFetch(new URL('/api/state', backend.origin))).json();
  doc.querySelector('#runButton').click();
  await answerDialog(window, '[{"i":1},{"i":2},{"i":3},{"i":4}]');
  await waitFor(() => !doc.querySelector('#runnerBackdrop').classList.contains('hidden'), { label: 'runner live control options' });
  for (const checkbox of doc.querySelectorAll('#runnerRequestList [data-request-id]')) checkbox.checked = checkbox.dataset.requestId === 'runner-ui-slow';
  doc.querySelector('#runnerRequestList').dispatchEvent(new window.Event('change', { bubbles: true }));
  doc.querySelector('#runnerDelay').value = '200';
  doc.querySelector('#runnerForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => observed.runnerSlowCount >= 1, { label: 'slow request start' });
  await waitFor(() => doc.querySelector('#runnerProgressOutput').textContent.includes('Slow runner request'), { label: 'runner progress result' });
  doc.querySelector('#runnerPauseButton').click();
  await waitFor(() => ui.state.runnerJobStatus === 'paused', { label: 'runner pause control' });
  const pausedRequestCount = observed.runnerSlowCount;
  await pause(70);
  assert.equal(observed.runnerSlowCount, pausedRequestCount);
  doc.querySelector('#runnerPauseButton').click();
  await waitFor(() => ui.state.runnerJobStatus === 'running', { label: 'runner resume control' });
  await waitFor(() => observed.runnerSlowCount > pausedRequestCount, { label: 'runner resumed request' });
  doc.querySelector('#runnerStopButton').click();
  await waitFor(() => ui.state.runnerRunId === null, { label: 'runner stop control completion' });
  assert.equal(ui.state.lastRunnerReport.status, 'stopped');
  assert.equal(ui.state.lastRunnerReport.results.length, pausedRequestCount + 1);
  assert.match(doc.querySelector('#responseSummary').textContent, /Run stopped/);
}

async function reorderFlowSteps(doc, window, remote) {
  doc.querySelector('#newFlowButton').click();
  await answerDialog(window, 'UI Flow');
  await waitFor(() => doc.querySelector('#flowList').textContent.includes('UI Flow'), { label: 'flow creation' });
  doc.querySelector('#addToFlowButton').click();
  await waitFor(() => doc.querySelector('#flowList').textContent.includes('· 1'), { label: 'add request to flow' });
  doc.querySelector('#newRequestButton').click();
  doc.querySelector('#requestNameInput').value = 'Flow second request';
  doc.querySelector('#url').value = `${remote.origin}/flow-second`;
  doc.querySelector('#saveButton').click();
  await waitFor(() => doc.querySelector('#toast').textContent === 'Request saved locally', { label: 'flow second request save' });
  doc.querySelector('#addToFlowButton').click();
  await waitFor(() => doc.querySelectorAll('#flowList .flow-step').length === 2, { label: 'second Flow step' });
  let flowStepLabels = [...doc.querySelectorAll('#flowList .flow-step > span')].map((item) => item.textContent);
  assert.deepEqual(flowStepLabels.map((label) => label.slice(3)), ['POST Form request', 'GET Flow second request']);
  doc.querySelector('#flowList [data-flow-action="move-down"]').click();
  await waitFor(() => doc.querySelector('#flowList .flow-step > span')?.textContent.includes('GET Flow second request'), { label: 'Flow step reorder' });
  flowStepLabels = [...doc.querySelectorAll('#flowList .flow-step > span')].map((item) => item.textContent);
  assert.deepEqual(flowStepLabels.map((label) => label.slice(3)), ['GET Flow second request', 'POST Form request']);
  doc.querySelectorAll('#flowList [data-flow-action="move-up"]')[1].click();
  await waitFor(() => doc.querySelector('#flowList .flow-step > span')?.textContent.includes('POST Form request'), { label: 'Flow reorder restore' });
  doc.querySelectorAll('#flowList [data-flow-action="remove-step"]')[1].click();
  await waitFor(() => doc.querySelectorAll('#flowList .flow-step').length === 1, { label: 'Flow step removal' });
}

async function editBranchesAndTransforms(doc, window, ui) {
  doc.querySelector('#flowList [data-flow-action="add-branch"]').click();
  await waitFor(() => doc.querySelectorAll('#flowList .flow-branch-editor').length === 1, { label: 'Flow status branch creation' });
  const branchElse = doc.querySelector('.flow-branch-request[aria-label="Request for any other response"]');
  const fallbackOption = [...branchElse.options].find((option) => option.textContent.includes('POST Form request'));
  assert.ok(fallbackOption);
  branchElse.value = fallbackOption.value; branchElse.dispatchEvent(new window.Event('change', { bubbles: true }));
  const fallbackRequestId = decodeURIComponent(fallbackOption.value.split(':')[1]);
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.steps[1]?.else?.requestId === fallbackRequestId, { label: 'Flow branch route selection' });
  const branchKind = doc.querySelector('.flow-branch-condition'); branchKind.value = 'jsonPathEquals'; branchKind.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('.flow-branch-path'), { label: 'Flow JSON condition editor' });
  const branchValue = doc.querySelector('.flow-branch-value'); branchValue.value = 'true'; branchValue.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.steps[1]?.condition?.kind === 'jsonPathEquals', { label: 'Flow JSON condition save' });
  branchKind.value = 'expression'; branchKind.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('.flow-branch-expression'), { label: 'Flow expression editor' });
  const branchExpression = doc.querySelector('.flow-branch-expression'); branchExpression.value = 'response.status < 200'; branchExpression.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.steps[1]?.condition?.expression === 'response.status < 200', { label: 'Flow expression condition save' });
  doc.querySelector('#flowList [data-flow-action="add-transform"]').click();
  await waitFor(() => doc.querySelectorAll('#flowList .flow-step').length === 3, { label: 'Flow variable node creation' });
  let transformScope = doc.querySelector('.flow-transform-scope');
  assert.ok(transformScope);
  transformScope.value = 'flow'; transformScope.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.steps[2]?.scope === 'flow', { label: 'Flow variable scope save' });
  let transformKey = doc.querySelector('.flow-transform-key'); transformKey.value = 'uiStatus'; transformKey.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.steps[2]?.key === 'uiStatus', { label: 'Flow variable name save' });
  const transformExpression = doc.querySelector('.flow-transform-expression'); transformExpression.value = 'response.status'; transformExpression.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.steps[2]?.expression === 'response.status', { label: 'Flow variable expression save' });
}

async function openFlowGraph(doc) {
  doc.querySelector('#flowList [data-flow-action="canvas"]').click();
  await waitFor(() => !doc.querySelector('#flowCanvasBackdrop').classList.contains('hidden'), { label: 'open visual Flow canvas' });
  assert.equal(doc.querySelectorAll('#flowCanvas .flow-graph-node').length, 6);
  assert.equal(doc.querySelector('.flow-graph-condition-expression').value, 'response.status < 200');
  assert.match(doc.querySelector('#flowCanvas').textContent, /HTTP Request[\s\S]*Condition[\s\S]*HTTP Request[\s\S]*HTTP Request/);
  assert.equal(doc.querySelector('.flow-graph-node-createVariable .flow-graph-variable-key').value, 'uiStatus');
  assert.equal(doc.querySelector('.flow-graph-node-createVariable .flow-graph-variable-expression').value, 'response.status');
  assert.equal(doc.querySelectorAll('#flowCanvas .flow-graph-links [data-flow-connection]').length, 6);
}

async function editGraphNodes(doc, window, ui) {
  const graphConditionKind = doc.querySelector('.flow-graph-condition-kind'); graphConditionKind.value = 'jsonPathEquals'; graphConditionKind.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('.flow-graph-condition-path'), { label: 'graph JSONPath condition editor' });
  let graphConditionExpected = doc.querySelector('.flow-graph-condition-value'); graphConditionExpected.value = 'true'; graphConditionExpected.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'condition')?.condition?.kind === 'jsonPathEquals', { label: 'graph JSONPath condition save' });
  doc.querySelector('.flow-graph-condition-kind').value = 'expression'; doc.querySelector('.flow-graph-condition-kind').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('.flow-graph-condition-expression'), { label: 'graph expression editor' });
  let graphConditionExpression = doc.querySelector('.flow-graph-condition-expression'); graphConditionExpression.value = 'response.status < 200'; graphConditionExpression.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'condition')?.condition?.expression === 'response.status < 200', { label: 'graph expression condition save' });
  const graphRequestSelect = doc.querySelector('.flow-graph-node-request .flow-graph-request-select'); graphRequestSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('#toast').textContent === 'Flow graph updated', { label: 'graph request reference save' });
  const graphConnection = [...doc.querySelectorAll('.flow-graph-connection')].find((select) => select.value);
  graphConnection.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('#toast').textContent === 'Flow connection updated', { label: 'graph port connection save' });
  let graphVariableScope = doc.querySelector('.flow-graph-node-createVariable .flow-graph-variable-scope'); graphVariableScope.value = 'environment'; graphVariableScope.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'createVariable')?.scope === 'environment', { label: 'graph variable scope edit' });
  doc.querySelector('.flow-graph-node-createVariable .flow-graph-variable-scope').value = 'flow'; doc.querySelector('.flow-graph-node-createVariable .flow-graph-variable-scope').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'createVariable')?.scope === 'flow', { label: 'graph variable scope restore' });
  doc.querySelector('#flowCanvasAddTransform').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-createVariable').length === 2, { label: 'canvas variable node creation' });
  doc.querySelector('#flowCanvas .flow-graph-node-createVariable:last-child [data-flow-action="remove-node"]').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-createVariable').length === 1, { label: 'canvas variable node removal' });
  doc.querySelector('#flowCanvasAddGetVariable').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-getVariable').length === 1, { label: 'graph Get Variable node creation' });
  let graphVariableKey = doc.querySelector('.flow-graph-node-getVariable .flow-graph-variable-key'); graphVariableKey.value = 'uiStatus'; graphVariableKey.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'getVariable')?.key === 'uiStatus', { label: 'graph variable key save' });
  doc.querySelector('#flowCanvasAddOutput').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-output').length === 1, { label: 'graph Output node creation' });
}

async function runFlowGraph(doc, window, ui, backend, environmentOption) {
  await openFlowGraph(doc);
  await editGraphNodes(doc, window, ui);
  doc.querySelector('#flowList [data-flow-action="rename"]').click();
  await answerDialog(window, 'Renamed UI Flow');
  await waitFor(() => doc.querySelector('#flowList').textContent.includes('Renamed UI Flow'), { label: 'Flow rename' });
  doc.querySelector('#flowCanvasRun').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('Flow complete'), { label: 'flow runner UI' });
  assert.match(doc.querySelector('#responseBody').textContent, /IF response\.status < 200 → false/);
  assert.match(doc.querySelector('#responseBody').textContent, /Set flow variable uiStatus/);
  assert.match(doc.querySelector('#responseBody').textContent, /Read flow variable uiStatus/);
  assert.match(doc.querySelector('#responseBody').textContent, /Output · 200/);
  assert.equal((await api(backend.origin, '/api/state')).environments.find((item) => item.id === environmentOption.value).values.some((item) => item.key === 'uiStatus'), false);
  doc.querySelector('#flowCanvasClose').click();
  doc.querySelector('#flowList [data-flow-action="delete"]').click();
  await confirmDialog(window);
  await waitFor(() => !doc.querySelector('#flowList').textContent.includes('Renamed UI Flow'), { label: 'Flow deletion' });
}

async function editLoops(doc, window, ui) {
  doc.querySelector('#newFlowButton').click();
  await answerDialog(window, 'Loop UI Flow');
  await waitFor(() => doc.querySelector('#flowList').textContent.includes('Loop UI Flow'), { label: 'loop Flow creation' });
  doc.querySelector('#flowList [data-flow-action="canvas"]').click();
  await waitFor(() => !doc.querySelector('#flowCanvasBackdrop').classList.contains('hidden'), { label: 'open empty Flow graph' });
  doc.querySelector('#flowCanvasAddFor').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-forEach').length === 1, { label: 'For Each node creation' });
  let forExpression = doc.querySelector('.flow-graph-for-expression'); forExpression.value = 'jsonPath("$.items")'; forExpression.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'forEach')?.expression === 'jsonPath("$.items")', { label: 'For Each expression save' });
  doc.querySelector('#flowCanvasAddCollect').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-collect').length === 1, { label: 'Collect node creation' });
  const forNode = ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId).graph.nodes.find((node) => node.type === 'forEach');
  const collectNode = ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId).graph.nodes.find((node) => node.type === 'collect');
  assert.equal(collectNode.forNodeId, forNode.id);
  assert.deepEqual(structuredClone(ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId).graph.connections.filter((connection) => connection.from.nodeId === forNode.id).map((connection) => connection.from.port)), ['each', 'done']);
  doc.querySelector('.flow-graph-collect-for').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('#toast').textContent === 'Flow node updated', { label: 'Collect target edit' });
  doc.querySelector('#flowCanvasAddRepeat').click();
  await waitFor(() => doc.querySelectorAll('#flowCanvas .flow-graph-node-repeat').length === 1, { label: 'Repeat node creation' });
  const repeatCount = doc.querySelector('.flow-graph-repeat-count');
  assert.equal(repeatCount.value, '3');
  repeatCount.value = '4'; repeatCount.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => ui.state.data.flows.find((flow) => flow.id === ui.state.selectedFlowId)?.graph.nodes.find((node) => node.type === 'repeat')?.count === 4, { label: 'Repeat count save' });
  doc.querySelector('#flowCanvasClose').click();
  doc.querySelector('#flowList [data-flow-action="delete"]').click();
  await confirmDialog(window);
  await waitFor(() => !doc.querySelector('#flowList').textContent.includes('Loop UI Flow'), { label: 'loop Flow deletion' });
  doc.querySelector('#secretScanButton').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('Local secret scan'), { label: 'secret scan UI' });
}

async function exerciseRunnerAndFlows({ doc, window, ui, backend, remote, nativeFetch, observed }, environmentOption) {
  const { selectedCheckbox, runnerCollectionId } = await runSelection({ ui, nativeFetch, backend, remote, doc, window });
  await downloadReport(window, doc, selectedCheckbox);
  await pauseAndStopRunner({ nativeFetch, backend, runnerCollectionId, remote, ui, doc, window, observed });
  await reorderFlowSteps(doc, window, remote);
  await editBranchesAndTransforms(doc, window, ui);
  await runFlowGraph(doc, window, ui, backend, environmentOption);
  await editLoops(doc, window, ui);
}

module.exports = { exerciseRunnerAndFlows };
