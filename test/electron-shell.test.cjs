const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const EventEmitter = require('node:events');
const Module = require('node:module');
const { waitFor } = require('./helpers.cjs');

test('Electron main configures a secure window, loopback backend, navigation policy, activate and cleanup', async () => {
  const modulePath = require.resolve('../main.cjs');
  delete require.cache[modulePath];
  const listeners = new Map(); const windows = []; const externalUrls = [];
  let readyCalls = 0; let quitCalls = 0; let closeCalls = 0; let loadedUrl;
  const backend = { origin: 'http://127.0.0.1:43210', close: async () => { closeCalls++; } };
  const app = {
    setAppUserModelId(value) { this.appId = value; },
    on(event, callback) { listeners.set(event, callback); },
    whenReady: () => Promise.resolve(),
    getPath: (name) => name === 'userData' ? '/tmp/test-user-data' : '',
    quit: () => { quitCalls++; }
  };
  class BrowserWindow {
    constructor(options) { this.options = options; this.events = new Map(); this.closed = false; windows.push(this); }
    loadURL(url) { loadedUrl = url; return Promise.resolve(); }
    on(event, callback) { this.events.set(event, callback); }
    static getAllWindows() { return windows.filter((window) => !window.closed); }
  }
  let choose;
  const electron = { app, BrowserWindow,
    ipcMain: { handle(channel, callback) { assert.equal(channel, 'choose-workspace-folder'); choose = callback; } },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['/test/workspace'] }) },
    shell: { openExternal: async (url) => { externalUrls.push(url); } } };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === './backend/server.cjs' && parent?.filename === modulePath) return { createBackend: async (options) => { readyCalls++; assert.equal(options.dataPath, path.join('/tmp/test-user-data', 'local-store.json')); return backend; } };
    return originalLoad.call(this, request, parent, isMain);
  };
  try { require(modulePath); } finally { Module._load = originalLoad; }
  await waitFor(() => windows.length === 1, { label: 'Electron window creation' });
  assert.equal(app.appId, 'local.postgirl.desktop');
  assert.equal(readyCalls, 1);
  const frame = {};
  windows[0].webContents = { mainFrame: frame };
  assert.equal(await choose({ sender: windows[0].webContents, senderFrame: frame }), '/test/workspace');
  assert.equal(await choose({ sender: windows[0].webContents, senderFrame: {} }), '');
  assert.equal(await choose({ sender: {} }), '');
  assert.equal(loadedUrl, `${backend.origin}/`);
  assert.equal(windows[0].options.width, 1440);
  assert.equal(windows[0].options.title, 'Postgirl');
  assert.equal(windows[0].options.icon, path.resolve(__dirname, '../renderer/postgirl.png'));
  assert.equal(windows[0].options.webPreferences.contextIsolation, true);
  assert.equal(windows[0].options.webPreferences.nodeIntegration, false);
  assert.equal(windows[0].options.webPreferences.sandbox, true);
  assert.match(windows[0].options.webPreferences.preload, /preload\.cjs$/);

  const contents = new EventEmitter(); let openHandler;
  contents.setWindowOpenHandler = (callback) => { openHandler = callback; };
  listeners.get('web-contents-created')({}, contents);
  assert.deepEqual(openHandler({ url: 'https://example.test' }), { action: 'deny' });
  assert.deepEqual(openHandler({ url: 'file:///tmp/example' }), { action: 'deny' });
  assert.deepEqual(externalUrls, ['https://example.test']);
  const outside = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('will-navigate', outside, 'https://example.test/'); assert.equal(outside.prevented, true);
  const inside = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('will-navigate', inside, `${backend.origin}/app.js`); assert.equal(inside.prevented, false);

  windows[0].closed = true; windows[0].events.get('closed')();
  await listeners.get('activate')();
  await waitFor(() => windows.length === 2, { label: 'Electron activate window' });
  listeners.get('window-all-closed')();
  const quit = { preventDefault() { this.prevented = true; } };
  await Promise.all([listeners.get('before-quit')(quit), listeners.get('before-quit')(quit)]);
  assert.equal(quit.prevented, true);
  await listeners.get('before-quit')(quit);
  assert.equal(closeCalls, 1);
  assert.equal(quitCalls, 2);
});

for (const { failure, keyring, legacy = false } of [
  { failure: 'backend failure' },
  { failure: 'legacy keyring error', keyring: true, legacy: true },
  { failure: 'current keyring error', keyring: true }
]) {
  test('Electron main reports a ' + failure + ' and quits cleanly', async () => {
    const modulePath = require.resolve('../main.cjs');
    delete require.cache[modulePath];
    let quitCalls = 0; let reported; let message;
    const error = new Error('fixture startup failure');
    if (keyring) error.code = 'ERR_PROFILE_DECRYPT';
    const app = {
      setAppUserModelId() {}, on() {}, whenReady: () => Promise.resolve(),
      getPath: () => '/tmp/test-user-data', quit: () => { quitCalls++; }
    };
    const electron = { app, dialog: { showErrorBox(title, text) { message = { title, text }; } } };
    const originalLoad = Module._load; const originalError = console.error;
    console.error = (...args) => { reported = args; };
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return electron;
      if (request === './backend/profile.cjs' && parent?.filename === modulePath) return { prepareProfile: () => legacy ? () => {} : undefined };
      if (request === './backend/server.cjs' && parent?.filename === modulePath) return { createBackend: async () => { throw error; } };
      return originalLoad.call(this, request, parent, isMain);
    };
    try { require(modulePath); } finally { Module._load = originalLoad; }
    try { await waitFor(() => quitCalls === 1, { label: 'Electron startup failure cleanup' }); }
    finally { console.error = originalError; }
    assert.equal(reported[0], 'Unable to start local backend:');
    assert.equal(reported[1], error);
    if (!keyring) assert.equal(message, undefined);
    else {
      assert.equal(message.title, 'Postgirl');
      assert.ok(message.text.startsWith(error.message));
      assert.equal(message.text.includes('--postgirl-keyring'), legacy);
    }
  });
}

test('Electron main runs CLI commands without opening a window and closes the local backend', async () => {
  const modulePath = require.resolve('../main.cjs');
  delete require.cache[modulePath];
  const originalArgv = process.argv;
  process.argv = [...originalArgv, '--cli', 'run', 'collection-id', '--format', 'json'];
  const listeners = new Map(); let exitCode = null; let closeCalls = 0; let cliArgs;
  const backend = { origin: 'http://127.0.0.1:42310', close: async () => { closeCalls++; } };
  const app = {
    setAppUserModelId() {}, on(event, callback) { listeners.set(event, callback); },
    whenReady: () => Promise.resolve(), getPath: () => '/tmp/cli-user-data',
    exit(code) { exitCode = code; }, quit() { throw new Error('GUI quit path should not run'); }
  };
  const electron = { app, BrowserWindow: class {}, shell: { openExternal() {} } };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === './backend/server.cjs' && parent?.filename === modulePath) return { createBackend: async (options) => {
      assert.equal(options.dataPath, path.join('/tmp/cli-user-data', 'local-store.json')); return backend;
    } };
    if (request === './backend/cli.cjs' && parent?.filename === modulePath) return { runCli: async (input) => {
      cliArgs = input; assert.equal(await input.openLocalBackend(), backend.origin); return 2;
    } };
    return originalLoad.call(this, request, parent, isMain);
  };
  try { require(modulePath); } finally { Module._load = originalLoad; }
  try { await waitFor(() => exitCode !== null, { label: 'headless CLI exit' }); }
  finally { process.argv = originalArgv; }
  assert.equal(exitCode, 2);
  assert.equal(closeCalls, 1);
  assert.deepEqual(cliArgs.args, ['run', 'collection-id', '--format', 'json']);
});

test('Preload exposes frozen metadata and a single folder picker action', async () => {
  const modulePath = require.resolve('../preload.cjs'); delete require.cache[modulePath];
  let exposed = null;
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { ipcRenderer: { invoke: async channel => channel }, contextBridge: { exposeInMainWorld: (key, value) => { exposed = { key, value }; } } };
    return originalLoad.call(this, request, parent, isMain);
  };
  try { require(modulePath); } finally { Module._load = originalLoad; }
  assert.equal(exposed.key, 'localApp');
  const { chooseWorkspaceFolder, ...metadata } = exposed.value;
  assert.deepEqual(metadata, { product: 'Postgirl', version: '0.1.0' });
  assert.equal(await chooseWorkspaceFolder(), 'choose-workspace-folder');
  assert.equal(Object.isFrozen(exposed.value), true);
});
