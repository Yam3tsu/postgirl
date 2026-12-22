const fs = require('node:fs');
const path = require('node:path');

// Earlier desktop builds stored the profile under the package or display
// name. Only consider an unambiguous directory with our store layout.
const previousNames = [/^[a-z][a-z0-9]*-free-local$/, /^[A-Z][a-zA-Z0-9]* Local$/];
function hasStore(directory) {
  return fs.existsSync(path.join(directory, 'local-store.json'));
}

function isPreviousProfile(directory) {
  const file = path.join(directory, 'local-store.json');
  if (!previousNames.some(pattern => pattern.test(path.basename(directory)))) return false;
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return [1, 2].includes(state?.schemaVersion)
      && ['collections', 'environments', 'history', 'flows'].every(key => Array.isArray(state[key]))
      && (state.schemaVersion === 1 || (
        ['mcpServers', 'performanceRuns', 'apiSpecs', 'workspaces'].every(key => Array.isArray(state[key]))
        && state.settings && typeof state.settings === 'object'
        && typeof state.activeWorkspaceId === 'string'
        && state.workspaces.some(ws => ws.id === state.activeWorkspaceId && typeof ws.name === 'string')
      ));
  } catch { return false; }
}

function reusePreviousProfile(app) {
  if (app.commandLine?.hasSwitch('user-data-dir')) return;
  const current = app.getPath('userData');
  if (path.basename(current).toLowerCase() !== 'postgirl' || hasStore(current)) return;
  const root = path.dirname(current);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return; }
  for (const pattern of previousNames) {
    const matches = entries.filter(entry => entry.isDirectory() && pattern.test(entry.name))
      .map(entry => path.join(root, entry.name)).filter(isPreviousProfile);
    if (!matches.length) continue;
    if (matches.length > 1) return;
    app.setPath('userData', matches[0]);
    app.setPath('sessionData', matches[0]);
    return matches[0];
  }
}

// Linux initializes the OS keyring before 'ready'. Keep the identity of
// the selected profile until then, and restore the UI name afterwards.
function prepareProfile(app, platform = process.platform) {
  const previous = reusePreviousProfile(app);
  if (platform !== 'linux' || app.commandLine?.hasSwitch('postgirl-keyring')) return;
  const directory = previous || app.getPath('userData');
  if (!previous && !isPreviousProfile(directory)) return;
  const displayName = app.getName();
  app.setName(path.basename(directory));
  return () => app.setName(displayName);
}

module.exports = { reusePreviousProfile, prepareProfile };
