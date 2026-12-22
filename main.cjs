const { app, BrowserWindow, shell, dialog, ipcMain } = require('electron');
const path = require('node:path');
const { createBackend } = require('./backend/server.cjs');
const { runCli } = require('./backend/cli.cjs');
const { prepareProfile } = require('./backend/profile.cjs');

let backend;
let windowRef;

app.setAppUserModelId('local.postgirl.desktop');
const restoreDisplayName = prepareProfile(app);
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (backend && !url.startsWith(backend.origin)) event.preventDefault();
  });
});

ipcMain?.handle('choose-workspace-folder', async (event) => {
  if (!windowRef || event.sender !== windowRef.webContents || event.senderFrame !== event.sender.mainFrame) return '';
  const result = await dialog.showOpenDialog(windowRef, { title: 'Choose a workspace repository', properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? '' : result.filePaths[0];
});

async function openWindow() {
  backend ||= await createBackend({ dataPath: path.join(app.getPath('userData'), 'local-store.json') });
  windowRef = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#1e1e1e',
    title: 'Postgirl',
    icon: path.join(__dirname, 'renderer', 'postgirl.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  await windowRef.loadURL(`${backend.origin}/`);
  windowRef.on('closed', () => { windowRef = null; });
}

async function runHeadlessCli(args) {
  let exitCode = 1;
  try {
    exitCode = await runCli({ args, openLocalBackend: async () => {
      backend ||= await createBackend({ dataPath: path.join(app.getPath('userData'), 'local-store.json'), workspaceSync: { automatic: false } });
      return backend.origin;
    } });
  } catch (error) {
    console.error('Unable to run local CLI:', error);
  } finally {
    if (backend) { await backend.close(); backend = null; }
    app.exit(exitCode);
  }
}

app.whenReady().then(() => {
  restoreDisplayName?.();
  const cliIndex = process.argv.indexOf('--cli');
  return cliIndex >= 0 ? runHeadlessCli(process.argv.slice(cliIndex + 1)) : openWindow();
}).catch((error) => {
  console.error('Unable to start local backend:', error);
  if (error.code === 'ERR_PROFILE_DECRYPT') {
    dialog.showErrorBox('Postgirl', error.message + (restoreDisplayName
      ? '\n\nIf you first saved encrypted values after the rename, restart with --postgirl-keyring.'
      : ''));
  }
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) openWindow();
});

let closing = false;
app.on('before-quit', async event => {
  if (!backend) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  try { await backend.close(); }
  finally { backend = null; app.quit(); }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
