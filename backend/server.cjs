const exchange = require('./routes/exchange.cjs');
const fs = require('node:fs/promises');
const http = require('node:http');
const library = require('./routes/collections.cjs');
const mqttRuntime = require('./mqtt.cjs');
const path = require('node:path');
const protocols = require('./routes/protocols.cjs');
const websocketRuntime = require('./websocket.cjs');
const workspaces = require('./routes/workspaces.cjs');
const { McpManager } = require('./mcp.cjs');
const { OAuthAuthorizationManager } = require('./oauth.cjs');
const { OAuthClientCredentialsTokenCache } = require('./request.cjs');
const { RunnerJobManager } = require('./runner.cjs');
const { Store } = require('./store.cjs');
const { appendPerformanceRun, handlePerformance, handleRun, handleRunnerHistory } = require('./routes/runs.cjs');
const { createGitService } = require('./git.cjs');
const { createWorkspaceSync } = require('./workspace-sync.cjs');
const { evaluateFlowArray, evaluateFlowScalar, flowBranchMatches, parseFlowExpression, parseFlowJsonPath } = require('./flow-expression.cjs');
const { handleCookies } = require('./local-request.cjs');
const { handleFlows } = require('./routes/flows.cjs');
const { handleMcp } = require('./routes/mcp.cjs');
const { handleMock, matchesMockJsonPath } = require('./mock.cjs');
const { handleSend, handleSpecs } = require('./routes/requests.cjs');
const { sendJson } = require('./http.cjs');

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function createBackend({ dataPath, workspaceSync }) {
  const store = new Store(dataPath);
  await store.load();
  const mqttConnections = new Map();
  const websocketManager = websocketRuntime.createWebSocketManager();
  const mcpManager = new McpManager();
  const oauthManager = new OAuthAuthorizationManager();
  const oauthRefreshes = new Map();
  const oauthClientCredentialsCache = new OAuthClientCredentialsTokenCache();
  const runnerJobs = new RunnerJobManager();
  const gitService = createGitService();
  const shared = createWorkspaceSync(store, workspaceSync);
  const services = {
    store, mqttConnections, websocketManager, mcpManager, oauthManager, oauthRefreshes,
    oauthClientCredentialsCache, runnerJobs, gitService, shared
  };
  const rendererDir = path.join(__dirname, '..', 'renderer');
  const pdfjsDir = path.resolve(__dirname, '..', 'node_modules', 'pdfjs-dist');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url, services);
      if (url.pathname.startsWith('/mock/')) return await handleMock(req, res, url, store);
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      if (url.pathname.startsWith('/vendor/pdfjs/')) {
        const relative = decodeURIComponent(url.pathname.slice('/vendor/pdfjs/'.length));
        const segments = relative.split('/');
        if (!['build', 'legacy', 'cmaps', 'standard_fonts', 'wasm'].includes(segments[0]) || segments.some((part) => !part || part === '.' || part === '..' || !/^[a-zA-Z0-9._-]+$/.test(part))) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        const extension = path.extname(relative);
        if (!['.mjs', '.wasm', '.bcmap', '.pfb', '.ttf', '.otf'].includes(extension)) return sendJson(res, 403, { error: 'Forbidden' });
        const file = path.resolve(pdfjsDir, relative);
        if (!file.startsWith(pdfjsDir + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
        const data = await fs.readFile(file);
        const contentType = extension === '.mjs' ? 'text/javascript; charset=utf-8' : extension === '.wasm' ? 'application/wasm' : extension === '.ttf' ? 'font/ttf' : 'application/octet-stream';
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
        res.end(data); return;
      }
      const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const file = path.resolve(rendererDir, relative);
      if (!file.startsWith(rendererDir + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
      const data = await fs.readFile(file);
      res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch (error) {
      sendJson(res, error.statusCode || 500, { error: error.message || 'Internal error' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => {
      for (const connection of mqttConnections.values()) mqttRuntime.disconnect(connection);
      mqttConnections.clear();
      websocketManager.closeAll();
      oauthClientCredentialsCache.clear();
      return Promise.all([shared.close(), mcpManager.close(), oauthManager.close(), runnerJobs.close(), new Promise((resolve) => server.close(resolve))]);
    }
  };
}

const handlers = {
  backup: exchange.handleBackup,
  codegen: exchange.handleCodegen,
  import: exchange.handleImport,
  export: exchange.handleExport,
  cookies: handleCookies,
  state: workspaces.handleState,
  'workspace-git': workspaces.handleSync,
  git: workspaces.handleGit,
  workspaces: workspaces.handleWorkspaces,
  workspace: workspaces.handleWorkspaces,
  environments: workspaces.handleEnvironments,
  environment: workspaces.handleEnvironments,
  globals: workspaces.handleGlobals,
  'editor-session': workspaces.handleSession,
  history: workspaces.handleSession,
  'secret-scan': workspaces.handleSecretScan,
  collections: library.handleCollections,
  folders: library.handleFolders,
  items: library.handleMove,
  'header-presets': library.handlePresets,
  requests: library.handleRequests,
  specs: handleSpecs,
  mcp: handleMcp,
  oauth: protocols.handleOAuth,
  grpc: protocols.handleGrpc,
  websocket: protocols.handleWebSocket,
  mqtt: protocols.handleMqtt,
  send: handleSend,
  flows: handleFlows,
  runner: handleRunnerHistory,
  run: handleRun,
  performance: handlePerformance
};

async function handleApi(req, res, url, services) {
  const route = url.pathname.slice('/api'.length);
  const namespace = route.split('/')[1];
  if (Object.hasOwn(handlers, namespace)) {
    const { store } = services;
    await handlers[namespace]({
      ...services, req, res, url, route, state: store.state, workspaceId: store.workspace()?.id
    });
  }
  if (!res.headersSent && !res.destroyed) sendJson(res, 404, { error: 'Unknown local API route' });
}

module.exports = { appendPerformanceRun, createBackend, evaluateFlowArray, evaluateFlowScalar, flowBranchMatches, matchesMockJsonPath, parseFlowExpression, parseFlowJsonPath };
