const test = require('node:test');
const { startClient } = require('./renderer-fixtures.cjs');
const { exerciseRequests } = require('./renderer-requests.cjs');
const { exerciseRunnerAndFlows } = require('./renderer-runs.cjs');
const { exerciseConnections } = require('./renderer-protocols.cjs');
const { exerciseResponseAndBodyEditors } = require('./renderer-results.cjs');
const { exerciseImports } = require('./renderer-imports.cjs');
const { exerciseWorkspacesAndTools } = require('./renderer-workspaces.cjs');

test('renderer drives workspace, collection drag-and-drop, request/query/form, environment, runner, Flow, WebSocket, performance and MCP UI', async (t) => {
  const client = await startClient(t);
  const environmentOption = await exerciseRequests(client);
  await exerciseRunnerAndFlows(client, environmentOption);
  await exerciseConnections(client);
  await exerciseResponseAndBodyEditors(client);
  await exerciseImports(client);
  await exerciseWorkspacesAndTools(client);
});
