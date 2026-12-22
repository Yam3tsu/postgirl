const assert = require('node:assert/strict');
const { answerDialog, mcpFixture } = require('./renderer-fixtures.cjs');
const { api, waitFor } = require('./helpers.cjs');
const { buildSchema, getIntrospectionQuery, graphqlSync } = require('graphql');

async function useWebSocket({ doc, ui, backend, remote, window, observed }) {
  doc.querySelector('#method').value = 'WEBSOCKET';
  const socketCollectionId = ui.state.selectedCollectionId;
  const socketCollection = ui.state.data.collections.find((item) => item.id === socketCollectionId);
  await api(backend.origin, `/api/collections/${socketCollectionId}`, { method: 'PATCH', body: { variables: [
    ...(socketCollection.variables || []), { key: 'socketBase', value: `ws://${new URL(remote.origin).host}` }, { key: 'socketMarker', value: 'collection-marker' }
  ] } });
  ui.state.data = await api(backend.origin, '/api/state');
  doc.querySelector('#url').value = '{{socketBase}}/socket';
  doc.querySelector('#headers').value = '{"x-socket-marker":"{{socketMarker}}"}';
  doc.querySelector('#authType').value = 'none';
  doc.querySelector('#authType').dispatchEvent(new window.Event('change', { bubbles: true }));
  doc.querySelector('#sendButton').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent === 'WebSocket connected', { label: 'WebSocket connect UI' });
  assert.equal(observed.socketHandshake, 'collection-marker');
  doc.querySelector('#socketMessage').value = '{{socketMarker}}-ui-message';
  doc.querySelector('#socketSend').click();
  await waitFor(() => doc.querySelector('#responseBody').textContent.includes('echo:collection-marker-ui-message'), { label: 'WebSocket echo UI' });
  doc.querySelector('#socketClose').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('WebSocket closed'), { label: 'WebSocket disconnect UI' });
  const websocketHistory = (await api(backend.origin, '/api/state')).history.find((item) => item.method === 'WEBSOCKET');
  assert.equal(websocketHistory.request.url, '{{socketBase}}/socket');
  assert.equal(websocketHistory.request.headers['x-socket-marker'], '{{socketMarker}}');
}

async function sendGrpc(doc, observed, ui, window) {
  doc.querySelector('#method').value = 'GRPC';
  doc.querySelector('#url').value = '127.0.0.1:1';
  doc.querySelector('#grpcService').value = 'fixture.Greeter';
  doc.querySelector('#grpcMethod').value = 'SayHello';
  doc.querySelector('#grpcProto').value = 'syntax = "proto3";';
  doc.querySelector('#sendButton').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('fixture.Greeter/SayHello'), { label: 'gRPC send UI' });
  assert.equal(observed.grpcUiRequestBody.collectionId, ui.state.selectedCollectionId);
  assert.equal(observed.grpcUiRequestBody.environmentId, doc.querySelector('#environmentSelect').value);
  const protoDependencies = doc.querySelector('#grpcProtoDependencies');
  Object.defineProperty(protoDependencies, 'files', { configurable: true, value: [{
    name: 'request.proto', webkitRelativePath: 'messages/request.proto', size: 72,
    text: async () => 'syntax = "proto3"; package fixture; message HelloRequest { string name = 1; }'
  }] });
  protoDependencies.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => doc.querySelector('#grpcProtoDependenciesStatus').textContent.includes('1 dependency'), { label: 'gRPC proto dependency folder load' });
  doc.querySelector('#grpcMessage').value = '[{"name":"Ada"},{"name":"Lin"}]';
  doc.querySelector('#sendButton').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('bidirectional'), { label: 'gRPC streaming response UI' });
  assert.deepEqual(observed.grpcUiRequestBody.grpc.message, [{ name: 'Ada' }, { name: 'Lin' }]);
  assert.deepEqual(observed.grpcUiRequestBody.grpc.protoFiles, [{ path: 'messages/request.proto', content: 'syntax = "proto3"; package fixture; message HelloRequest { string name = 1; }' }]);
  assert.match(doc.querySelector('#responseBody').textContent, /ui-Ada/);
}

async function useMqtt(doc, observed, ui) {
  doc.querySelector('#method').value = 'MQTT';
  doc.querySelector('#url').value = 'mqtt://127.0.0.1:1883';
  doc.querySelector('#sendButton').click();
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('MQTT connected'), { label: 'MQTT connect UI' });
  assert.equal(observed.mqttUiConnectBody.collectionId, ui.state.selectedCollectionId);
  assert.equal(observed.mqttUiConnectBody.environmentId, doc.querySelector('#environmentSelect').value);
  doc.querySelector('#mqttDisconnect').click();
  await waitFor(() => doc.querySelector('#mqttState').textContent === 'Disconnected', { label: 'MQTT disconnect UI' });
}

async function runPerformanceProfile(doc, remote, window, ui) {
  doc.querySelector('#method').value = 'GET';
  doc.querySelector('#url').value = `${remote.origin}/echo`;
  doc.querySelector('#performanceButton').click();
  await waitFor(() => !doc.querySelector('#performanceBackdrop').classList.contains('hidden'), { label: 'performance profile dialog' });
  const performanceFile = doc.querySelector('#performanceDataFile');
  Object.defineProperty(performanceFile, 'files', { configurable: true, value: [{ name: 'too-large.csv', size: 10 * 1024 * 1024 + 1, text: async () => '' }] });
  performanceFile.dispatchEvent(new window.Event('change'));
  assert.match(doc.querySelector('#toast').textContent, /limited to 10 MiB/);
  assert.equal(performanceFile.value, '');
  assert.equal(ui.state.performanceIterations, null);
  Object.defineProperty(performanceFile, 'files', { configurable: true, value: [{ name: 'load-data.csv', size: 22, text: async () => 'sample\nfirst-row\nsecond-row' }] });
  performanceFile.dispatchEvent(new window.Event('change'));
  await waitFor(() => ui.state.performanceIterations?.length === 2, { label: 'performance dataset file import' });
  assert.equal(doc.querySelector('#performanceDataSummary').textContent, 'load-data.csv · 2 row(s) loaded (max 100).');
  doc.querySelector('#performanceClearDataButton').click();
  assert.equal(ui.state.performanceIterations, null);
  assert.equal(doc.querySelector('#performanceDataSummary').textContent, 'No dataset loaded; the saved request uses current Collection and Environment values.');
  Object.defineProperty(performanceFile, 'files', { configurable: true, value: [{ name: 'load-data.csv', size: 22, text: async () => 'sample\nfirst-row\nsecond-row' }] });
  performanceFile.dispatchEvent(new window.Event('change'));
  await waitFor(() => ui.state.performanceIterations?.length === 2, { label: 'performance dataset reload after clear' });
  doc.querySelector('#performanceDatasetDistribution').value = 'round-robin';
  doc.querySelector('#performanceMaxUsers').value = '2';
  doc.querySelector('#performanceMaxUsers').dispatchEvent(new window.Event('input', { bubbles: true }));
  doc.querySelector('#performanceDuration').value = '1';
  const profileSelect = doc.querySelector('#performanceProfileType'); profileSelect.value = 'ramp-up';
  profileSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  const rampStart = doc.querySelector('[data-point-id="rampLeadStart"] [data-point-percent]'); rampStart.value = '20';
  const rampEnd = doc.querySelector('[data-point-id="rampLeadEnd"] [data-point-percent]'); rampEnd.value = '70';
  const distributionSelect = doc.querySelector('#performanceDatasetDistribution');
  distributionSelect.add(new window.Option('Invalid', 'invalid'));
  distributionSelect.value = 'invalid';
  doc.querySelector('#performanceForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  assert.match(doc.querySelector('#toast').textContent, /Choose a valid performance data distribution/);
  assert.equal(doc.querySelector('#performanceBackdrop').classList.contains('hidden'), false);
  distributionSelect.value = 'round-robin';
  doc.querySelector('#performanceForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}

async function checkPerformanceReport(doc, observed, ui) {
  await waitFor(() => doc.querySelector('#responseSummary').textContent.includes('Performance run complete'), { timeoutMs: 5000, label: 'performance UI' });
  const performanceReport = JSON.parse(doc.querySelector('#responseBody').textContent);
  assert.ok(performanceReport.total > 0);
  assert.equal(performanceReport.profileType, 'ramp-up');
  assert.equal(performanceReport.datasetRows, 2);
  assert.equal(performanceReport.datasetDistribution, 'round-robin');
  assert.match(doc.querySelector('#responseSummary').textContent, /ramp-up.*2 data rows/);
  assert.ok(performanceReport.systemMetricsSummary.sampleCount > 0);
  assert.match(doc.querySelector('#responseMeta').textContent, /System CPU/);
  assert.match(doc.querySelector('#responseMeta').textContent, /app RSS peak/);
  assert.deepEqual(performanceReport.controlPoints.map((point) => point.timeMs), [0, 200, 700, 1000]);
  assert.equal(observed.performanceRequestBody.request.collectionId, ui.state.selectedCollectionId);
  assert.equal(observed.performanceRequestBody.profileType, 'ramp-up');
  assert.equal(observed.performanceRequestBody.datasetDistribution, 'round-robin');
  assert.deepEqual(observed.performanceRequestBody.iterations, [{ sample: 'first-row' }, { sample: 'second-row' }]);
  assert.deepEqual(observed.performanceRequestBody.controlPoints.map((point) => point.timeMs), [0, 200, 700, 1000]);
  return performanceReport;
}

async function comparePerformanceRuns({ backend, remote, doc, performanceReport, window, observed }) {
  await api(backend.origin, '/api/performance', { body: {
    request: { url: remote.origin, method: 'GET', name: 'Comparison request' }, durationMs: 1000, concurrency: 1
  } });
  doc.querySelector('#performanceHistoryButton').click();
  await waitFor(() => doc.querySelector('#performanceHistoryStatus').textContent.includes('2 saved runs'), { label: 'performance history UI' });
  const historyEntry = [...doc.querySelectorAll('.performance-history-row')]
    .find((entry) => entry.querySelector('.performance-run-selector').dataset.runId === performanceReport.id);
  assert.match(historyEntry.textContent, /GET/);
  assert.match(historyEntry.textContent, /ramp-up/);
  assert.equal(doc.querySelector('#performanceCompareButton').disabled, true);
  for (const checkbox of doc.querySelectorAll('.performance-run-selector')) {
    checkbox.checked = true; checkbox.dispatchEvent(new window.Event('change', { bubbles: true }));
  }
  assert.equal(doc.querySelector('#performanceCompareButton').disabled, false);
  doc.querySelector('#performanceCompareButton').click();
  await waitFor(() => !doc.querySelector('#performanceComparison').classList.contains('hidden'), { label: 'performance comparison UI' });
  assert.match(doc.querySelector('#performanceComparisonTitle').textContent, /2 reports/);
  assert.match(doc.querySelector('#performanceComparisonMetrics').textContent, /p95 latency/);
  assert.ok([...doc.querySelectorAll('#performanceComparisonMetrics thead th')].some((cell) => cell.textContent.includes('Comparison request')));
  assert.equal(doc.querySelectorAll('#performanceComparisonCharts svg').length, 3);
  assert.equal(doc.querySelectorAll('#performanceComparisonCharts .comparison-series').length, 6);
  historyEntry.querySelector('button').click();
  assert.equal(doc.querySelector('#performanceHistoryBackdrop').classList.contains('hidden'), true);
  assert.equal(JSON.parse(doc.querySelector('#responseBody').textContent).id, performanceReport.id);
  doc.querySelector('#performanceHistoryButton').click();
  await waitFor(() => doc.querySelectorAll('.performance-history-row').length === 2, { label: 'performance history reload' });
  const originalHistoryRow = [...doc.querySelectorAll('.performance-history-row')]
    .find((entry) => entry.querySelector('.performance-run-selector').dataset.runId === performanceReport.id);
  originalHistoryRow.querySelector('.performance-history-actions button:last-child').click();
  await waitFor(() => doc.querySelectorAll('.performance-history-row').length === 1, { label: 'performance history first delete' });
  doc.querySelector('.performance-history-actions button:last-child').click();
  await waitFor(() => doc.querySelector('#performanceHistoryStatus').textContent === 'No saved performance runs.', { label: 'performance history delete' });
  assert.deepEqual((await api(backend.origin, '/api/performance/runs')).runs, []);
  doc.querySelector('#performanceHistoryClose').click();
  assert.equal(doc.querySelector('#performanceHistoryBackdrop').classList.contains('hidden'), true);
  observed.failPerformanceHistoryRequests = true;
  doc.querySelector('#performanceHistoryButton').click();
  await waitFor(() => doc.querySelector('#performanceHistoryStatus').textContent === 'Could not load saved performance runs.', { label: 'performance history load error' });
  assert.match(doc.querySelector('#toast').textContent, /fixture history error/);
  observed.failPerformanceHistoryRequests = false;
  doc.querySelector('#performanceHistoryClose').click();
}

async function editMcpServer(doc, window, ui) {
  doc.querySelector('#mcpName').value = 'UI MCP';
  doc.querySelector('#mcpCommand').value = process.execPath;
  doc.querySelector('#mcpArgs').value = JSON.stringify([mcpFixture]);
  doc.querySelector('#mcpSaveButton').click();
  await waitFor(() => doc.querySelector('#mcpServerList').textContent.includes('UI MCP'), { label: 'MCP server save UI' });
  doc.querySelector('.mcp-server-row .mcp-mini').click();
  await waitFor(() => doc.querySelector('#mcpStatus').textContent.includes('Connected'), { timeoutMs: 8000, label: 'MCP connect UI' });
  const toolButton = [...doc.querySelectorAll('#mcpTools button')].find((button) => button.textContent === 'Call');
  assert.ok(toolButton);
  toolButton.click();
  await answerDialog(window, '{"text":"from-ui"}');
  await waitFor(() => doc.querySelector('#mcpOutput').textContent.includes('echo:from-ui'), { label: 'MCP tool invocation UI' });
  doc.querySelector('.mcp-server-row [title="Edit server configuration"]').click();
  assert.equal(doc.querySelector('#mcpName').value, 'UI MCP');
  assert.equal(ui.state.mcpEditingServerId, ui.state.selectedMcpServerId);
  assert.equal(doc.querySelector('#mcpSaveButton').textContent, 'Update server locally');
  doc.querySelector('#mcpName').value = 'UI MCP Edited';
  doc.querySelector('#mcpSaveButton').click();
  await waitFor(() => doc.querySelector('#mcpServerList').textContent.includes('UI MCP Edited'), { label: 'MCP configuration update UI' });
  assert.equal(ui.state.mcpEditingServerId, null);
  assert.equal(doc.querySelector('#mcpStatus').textContent, 'Saved · disconnected');
}

function checkAuthFields(ui, doc) {
  assert.deepEqual(ui.allRequests({ items: [{ name: 'Nested', item: [{ id: 'nested', name: 'child' }] }] })[0].displayPath, 'Nested / child');
  doc.querySelector('#authType').value = 'basic';
  ui.renderAuthFields({ values: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'secret' }] });
  assert.deepEqual([...doc.querySelectorAll('#authFields input')].map((input) => input.dataset.key), ['username', 'password']);
  assert.equal(doc.querySelector('#authFields [data-key="password"]').type, 'password');
  doc.querySelector('#authType').value = 'digest';
  ui.renderAuthFields({ values: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'digest-secret' }, { key: 'algorithm', value: 'SHA-256' }, { key: 'qop', value: 'auth-int' }] });
  assert.equal(doc.querySelector('#authFields [data-key="password"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="algorithm"]').value, 'SHA-256');
  assert.equal(doc.querySelector('#authFields [data-key="qop"]').value, 'auth-int');
  assert.equal(ui.readRequest().auth.type, 'digest');
  doc.querySelector('#authType').value = 'jwt';
  ui.renderAuthFields({ values: [{ key: 'algorithm', value: 'HS384' }, { key: 'secret', value: 'jwt-secret' }, { key: 'payload', value: '{"sub":"ada"}' }, { key: 'isSecretBase64Encoded', value: 'true' }, { key: 'addTokenTo', value: 'queryParam' }] });
  assert.equal(doc.querySelector('#authFields [data-key="secret"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="payload"]').tagName, 'TEXTAREA');
  assert.equal(doc.querySelector('#authFields [data-key="algorithm"]').value, 'HS384');
  assert.equal(doc.querySelector('#authFields [data-key="isSecretBase64Encoded"]').value, 'true');
  assert.equal(doc.querySelector('#authFields [data-key="addTokenTo"]').value, 'queryParam');
  assert.equal(ui.readRequest().auth.type, 'jwt');
  doc.querySelector('#authType').value = 'oauth2';
  ui.renderAuthFields({ values: [{ key: 'clientAuth', value: 'body' }, { key: 'clientSecret', value: 'stored-secret' }] });
  assert.equal(doc.querySelector('#authFields [data-key="clientSecret"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="clientAuth"]').value, 'body');
  doc.querySelector('#authType').value = 'awsv4';
  ui.renderAuthFields({ values: [
    { key: 'accessKey', value: 'local-access' }, { key: 'secretKey', value: 'local-secret' },
    { key: 'sessionToken', value: 'session-secret' }, { key: 'region', value: 'eu-west-1' },
    { key: 'service', value: 'execute-api' }, { key: 'addAuthDataToQuery', value: 'true' }
  ] });
  assert.equal(doc.querySelector('#authFields [data-key="secretKey"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="sessionToken"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="region"]').value, 'eu-west-1');
  assert.equal(doc.querySelector('#authFields [data-key="addAuthDataToQuery"]').value, 'true');
  const awsRequest = ui.readRequest();
  assert.equal(awsRequest.auth.type, 'awsv4');
  assert.equal(awsRequest.auth.values.find((item) => item.key === 'addAuthDataToQuery').value, 'true');
  doc.querySelector('#authType').value = 'edgegrid';
  ui.renderAuthFields({ values: [
    { key: 'accessToken', value: 'edge-access' }, { key: 'clientToken', value: 'edge-client' },
    { key: 'clientSecret', value: 'edge-secret' }, { key: 'baseURL', value: 'api.example.test' },
    { key: 'headersToSign', value: 'content-type;x-test' }, { key: 'maxBodySize', value: '131072' }
  ] });
  assert.equal(doc.querySelector('#authFields [data-key="accessToken"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="clientToken"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="clientSecret"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="headersToSign"]').value, 'content-type;x-test');
  assert.equal(ui.readRequest().auth.type, 'edgegrid');
}

function checkHawkAndOAuth(doc, ui) {
  doc.querySelector('#authType').value = 'hawk';
  ui.renderAuthFields({ values: [
    { key: 'authId', value: 'hawk-id' }, { key: 'authKey', value: 'hawk-secret' },
    { key: 'algorithm', value: 'sha1' }, { key: 'includePayloadHash', value: 'true' },
    { key: 'extraData', value: 'context' }, { key: 'app', value: 'local-app' }
  ] });
  assert.equal(doc.querySelector('#authFields [data-key="authKey"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="algorithm"]').value, 'sha1');
  assert.equal(doc.querySelector('#authFields [data-key="includePayloadHash"]').value, 'true');
  assert.equal(ui.readRequest().auth.type, 'hawk');
  doc.querySelector('#authType').value = 'oauth1';
  ui.renderAuthFields({ values: [
    { key: 'consumerKey', value: 'consumer-id' }, { key: 'consumerSecret', value: 'consumer-secret' },
    { key: 'token', value: 'oauth-token' }, { key: 'tokenSecret', value: 'token-secret' },
    { key: 'signatureMethod', value: 'HMAC-SHA512' }, { key: 'includeBodyHash', value: 'true' },
    { key: 'addParamsToHeader', value: 'false' }, { key: 'privateKey', value: 'PRIVATE KEY' }
  ] });
  assert.equal(doc.querySelector('#authFields [data-key="consumerSecret"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="token"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="tokenSecret"]').type, 'password');
  assert.equal(doc.querySelector('#authFields [data-key="signatureMethod"]').value, 'HMAC-SHA512');
  assert.equal(doc.querySelector('#authFields [data-key="privateKey"]').tagName, 'TEXTAREA');
  assert.equal(ui.readRequest().auth.type, 'oauth1');
}

async function importGraphql(ui, doc) {
  const graphqlSource = 'type Query { hello(name: String): String } type Mutation { create(name: String!): Item! } type Item { id: ID! }';
  const introspection = graphqlSync({ schema: buildSchema(graphqlSource), source: getIntrospectionQuery() }).data;
  const introspectionText = JSON.stringify(introspection);
  await ui.importCollection({ name: 'schema.json', size: Buffer.byteLength(introspectionText), text: async () => introspectionText });
  assert.equal(ui.state.graphqlImportContent.__schema.types.length > 0, true);
  assert.equal(doc.querySelector('#graphqlImportBackdrop').classList.contains('hidden'), false);
  doc.querySelector('#graphqlImportCancel').click();
  await ui.importCollection({ name: 'api.graphql', size: Buffer.byteLength(graphqlSource), text: async () => graphqlSource });
  assert.equal(doc.querySelector('#graphqlImportBackdrop').classList.contains('hidden'), false);
  doc.querySelector('#graphqlImportDepth').value = '2';
  doc.querySelector('#graphqlIncludeDeprecated').checked = true;
  doc.querySelector('#graphqlImportConfirm').click();
  await waitFor(() => ui.state.data.collections.some((item) => item.name === 'Postgirl Collection (from GraphQL)'), { label: 'GraphQL schema import UI' });
  const generatedGraphql = ui.state.data.collections.find((item) => item.name === 'Postgirl Collection (from GraphQL)');
  assert.ok(generatedGraphql.items.some((item) => item.name === 'queries'));
  assert.ok(generatedGraphql.items.some((item) => item.name === 'mutations'));
  assert.match(generatedGraphql.items.find((item) => item.name === 'queries').item[0].graphql.query, /hello/);
}

function checkClientCertificates(doc, ui) {
  doc.querySelector('#authType').value = 'mtls';
  ui.renderAuthFields({ values: [
    { key: 'clientCertificate', value: 'CERT PEM' }, { key: 'clientPrivateKey', value: 'KEY PEM' },
    { key: 'clientPassphrase', value: 'key-passphrase' }, { key: 'certificateAuthority', value: 'CA PEM' }
  ] });
  assert.equal(doc.querySelector('#authFields [data-key="clientCertificate"]').tagName, 'TEXTAREA');
  assert.equal(doc.querySelector('#authFields [data-key="clientPrivateKey"]').value, 'KEY PEM');
  assert.equal(doc.querySelector('#authFields [data-key="clientPassphrase"]').type, 'password');
  const mtlsRequest = ui.readRequest();
  assert.equal(mtlsRequest.auth.type, 'mtls');
  assert.equal(mtlsRequest.auth.values.find((item) => item.key === 'certificateAuthority').value, 'CA PEM');
  doc.querySelector('#authType').value = 'oauth2';
  ui.renderAuthFields({ values: [{ key: 'clientAuth', value: 'body' }, { key: 'clientSecret', value: 'stored-secret' }] });
  doc.querySelector('#authFields [data-key="tokenUrl"]').value = 'http://127.0.0.1/token';
  doc.querySelector('#authFields [data-key="clientId"]').value = 'client';
  const oauthRequest = ui.readRequest();
  assert.equal(oauthRequest.auth.type, 'oauth2');
  assert.equal(oauthRequest.auth.values.find((item) => item.key === 'clientSecret').value, 'stored-secret');
  assert.equal(oauthRequest.auth.values.find((item) => item.key === 'clientAuth').value, 'body');
}

async function exerciseConnections({ doc, window, ui, backend, remote, observed }) {
  await useWebSocket({ doc, ui, backend, remote, window, observed });
  await sendGrpc(doc, observed, ui, window);
  await useMqtt(doc, observed, ui);
  await runPerformanceProfile(doc, remote, window, ui);
  const performanceReport = await checkPerformanceReport(doc, observed, ui);
  await comparePerformanceRuns({ backend, remote, doc, performanceReport, window, observed });
  await editMcpServer(doc, window, ui);

  checkAuthFields(ui, doc);
  checkHawkAndOAuth(doc, ui);
  await importGraphql(ui, doc);
  checkClientCertificates(doc, ui);
}

module.exports = { exerciseConnections };
