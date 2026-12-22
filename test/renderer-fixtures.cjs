const { withBackend } = require('./helpers.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { WebSocketServer } = require('ws');
const { loadRendererScripts } = require('./renderer-editor.cjs');
const { startHttpServer, waitFor } = require('./helpers.cjs');

const htmlPath = path.join(__dirname, '..', 'renderer', 'index.html');
const mcpFixture = path.join(__dirname, 'fixtures', 'mcp-stdio-server.cjs');
const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function answerDialog(window, value) {
  const document = window.document;
  await waitFor(() => !document.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'dialog opening' });
  document.querySelector('#dialogInput').value = value;
  document.querySelector('#dialogForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await pause();
}

async function answerDialogTextarea(window, value) {
  const document = window.document;
  await waitFor(() => !document.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'multiline dialog opening' });
  document.querySelector('#dialogTextarea').value = value;
  document.querySelector('#dialogForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await pause();
}

async function confirmDialog(window) {
  const document = window.document;
  await waitFor(() => !document.querySelector('#dialogBackdrop').classList.contains('hidden'), { label: 'confirmation dialog' });
  document.querySelector('#dialogForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await pause();
}

async function submitRunnerDialog(window, { requestIds, delayMs = '0' } = {}) {
  const document = window.document;
  await waitFor(() => !document.querySelector('#runnerBackdrop').classList.contains('hidden'), { label: 'runner options dialog' });
  if (requestIds) {
    const selected = new Set(requestIds);
    for (const checkbox of document.querySelectorAll('#runnerRequestList [data-request-id]')) {
      checkbox.checked = selected.has(checkbox.dataset.requestId);
    }
    document.querySelector('#runnerRequestList').dispatchEvent(new window.Event('change', { bubbles: true }));
  }
  document.querySelector('#runnerDelay').value = delayMs;
  document.querySelector('#runnerForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await pause();
}

function dispatchDrag(target, type, dataTransfer) {
  const event = new target.ownerDocument.defaultView.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  target.dispatchEvent(event);
}

async function startEchoServices(observed, t) {
  const remote = await startHttpServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => {
      const respond = () => {
        if (req.url === '/oauth/token') {
          const body = Buffer.concat(chunks).toString();
          const refreshed = body.includes('grant_type=refresh_token');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(refreshed
            ? { access_token: 'oauth-ui-refreshed-token', refresh_token: 'oauth-ui-rotated-refresh', expires_in: 120 }
            : { access_token: 'oauth-ui-token', refresh_token: 'oauth-ui-refresh', token_type: 'Bearer', expires_in: 60 })); return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['session=ui; Path=/', 'theme=dark; Path=/'] });
        res.end(JSON.stringify({ url: req.url, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() }));
      };
      if (req.url === '/runner-slow') { observed.runnerSlowCount++; setTimeout(respond, 100); }
      else respond();
    });
  });
  t.after(() => remote.close());
  const websocketServer = new WebSocketServer({ server: remote.server });
  websocketServer.on('connection', (socket, request) => {
    observed.socketHandshake = request.headers['x-socket-marker'];
    socket.on('message', (message) => socket.send(`echo:${message}`));
  });
  t.after(() => new Promise((resolve) => websocketServer.close(resolve)));
  return remote;
}

async function createWindow(backend, t) {
  const documentText = await fs.readFile(htmlPath, 'utf8');
  const dom = new JSDOM(documentText, { url: `${backend.origin}/`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  return { window, dom };
}

function cookieResponse(rendererCookieJar, options) {
  const respondJson = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const addCookie = (cookie) => {
    const parsed = new URL(cookie.url);
    const normalized = {
      key: cookie.key, value: cookie.value, domain: cookie.domain || parsed.hostname,
      hostOnly: cookie.hostOnly !== false, path: cookie.path || '/', secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true, sameSite: cookie.sameSite || null, expires: cookie.expires || null
    };
    const existing = rendererCookieJar.findIndex((item) => item.key === normalized.key && item.domain === normalized.domain && item.path === normalized.path);
    if (existing < 0) rendererCookieJar.push(normalized); else rendererCookieJar[existing] = normalized;
    return normalized;
  };
  if (!options?.method || options.method === 'GET') return respondJson({ cookies: structuredClone(rendererCookieJar) });
  const body = JSON.parse(options.body || '{}');
  if (options.method === 'PUT') {
    const prior = body.previous || {};
    const index = rendererCookieJar.findIndex((item) => item.key === prior.key && item.domain === prior.domain && item.path === prior.path);
    if (index >= 0) rendererCookieJar.splice(index, 1);
    addCookie(body.cookie);
  } else addCookie(body);
  return respondJson({ cookies: structuredClone(rendererCookieJar) });
}

function deleteCookieResponse(options, rendererCookieJar) {
  const selector = JSON.parse(options.body);
  const index = rendererCookieJar.findIndex((item) => item.key === selector.key && item.domain === selector.domain && item.path === selector.path);
  if (index >= 0) rendererCookieJar.splice(index, 1);
  return new Response(JSON.stringify({ cookies: structuredClone(rendererCookieJar) }), { headers: { 'content-type': 'application/json' } });
}

function grpcResponse(observed, options) {
  observed.grpcUiRequestBody = JSON.parse(options.body);
  const streamed = Array.isArray(observed.grpcUiRequestBody.grpc.message);
  return new Response(JSON.stringify({
    service: 'fixture.Greeter', method: streamed ? 'Chat' : 'SayHello', streamMode: streamed ? 'bidirectional' : 'unary',
    responseTime: 1, target: '127.0.0.1:1',
    ...(streamed ? { responses: observed.grpcUiRequestBody.grpc.message.map((item) => ({ message: `ui-${item.name}` })) } : { response: { message: 'ui-gRPC' } })
  }), { headers: { 'content-type': 'application/json' } });
}

function installBackendStubs(window, backend, rendererCookieJar, observed, nativeFetch) {
  window.fetch = async (input, options) => {
    const target = new URL(String(input), backend.origin);
    if (target.pathname === '/api/cookies') {
      return cookieResponse(rendererCookieJar, options);
    }
    if (target.pathname === '/api/cookies/delete' && options?.body) {
      return deleteCookieResponse(options, rendererCookieJar);
    }
    if (target.pathname === '/api/performance' && options?.body) observed.performanceRequestBody = JSON.parse(options.body);
    if (target.pathname === '/api/performance/runs' && observed.failPerformanceHistoryRequests) {
      return new Response(JSON.stringify({ error: 'fixture history error' }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    if (target.pathname === '/api/grpc' && options?.body) {
      return grpcResponse(observed, options);
    }
    if (target.pathname === '/api/mqtt/connect' && options?.body) {
      observed.mqttUiConnectBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ id: 'ui-mqtt-connection', broker: observed.mqttUiConnectBody.broker, connected: true }), { headers: { 'content-type': 'application/json' } });
    }
    if (target.pathname === '/api/mqtt/ui-mqtt-connection/messages') return new Response('{"messages":[]}', { headers: { 'content-type': 'application/json' } });
    if (target.pathname === '/api/mqtt/ui-mqtt-connection/disconnect') return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
    const response = await nativeFetch(new URL(String(input), backend.origin), options);
    return response;
  };
}

async function startRenderer(window, nativeFetch, dom) {
  window.open = (value) => {
    const authorization = new URL(value);
    setTimeout(() => {
      const callbackUrl = new URL(authorization.searchParams.get('redirect_uri'));
      callbackUrl.searchParams.set('code', 'renderer-code');
      callbackUrl.searchParams.set('state', authorization.searchParams.get('state'));
      nativeFetch(callbackUrl).catch(() => {});
    }, 20);
    return null;
  };
  window.structuredClone = structuredClone;
  window.AbortController = AbortController;
  window.WebSocket = global.WebSocket;
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
  window.Blob = Blob;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  await loadRendererScripts(dom);
  const app = window.Postgirl;
  const ui = {
    ...window.PostgirlRunnerData,
    state: app.state, allRequests: app.allRequests,
    ...app.editor,
    ...app.auth,
    ...app.mockEditor,
    ...app.collections,
    ...app.flowCanvas,
    ...app.response,
    ...app.transfers
  };
  await waitFor(() => window.document.querySelector('#collectionList').textContent.includes('Create a collection'), { label: 'initial renderer state' }).catch((error) => {
    throw new Error(`${error.message} toast=${window.document.querySelector('#toast').textContent}; list=${window.document.querySelector('#collectionList').textContent}`);
  });
  return ui;
}

async function startClient(t) {
  const { backend } = await withBackend(t);
  const observed = { runnerSlowCount: 0, failPerformanceHistoryRequests: false };
  const remote = await startEchoServices(observed, t);
  const { window, dom } = await createWindow(backend, t);
  const nativeFetch = globalThis.fetch;
  const rendererCookieJar = [];

  installBackendStubs(window, backend, rendererCookieJar, observed, nativeFetch);
  const ui = await startRenderer(window, nativeFetch, dom);
  const doc = window.document;
  return { doc, window, ui, backend, remote, nativeFetch, observed, t };
}

module.exports = { startClient, answerDialog, answerDialogTextarea, confirmDialog, dispatchDrag, mcpFixture, pause, submitRunnerDialog };
