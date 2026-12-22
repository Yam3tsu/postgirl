const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { reusePreviousProfile } = require('../backend/profile.cjs');
const { makeTempDir } = require('./helpers.cjs');

const saved = JSON.stringify({ schemaVersion: 2, collections: [], environments: [], history: [], flows: [],
  mcpServers: [], apiSpecs: [], performanceRuns: [], settings: {},
  workspaces: [{ id: 'one', name: 'Workspace' }], activeWorkspaceId: 'one' });

test('Postgirl chooses an existing desktop profile without moving stores or overriding a current or explicit profile', async t => {
  const root = await makeTempDir('postgirl-profile-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const current = path.join(root, 'Postgirl');
  const profile = async name => {
    const directory = path.join(root, name);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'local-store.json'), saved);
    return directory;
  };
  function resolve(explicit = false) {
    const paths = { userData: current, sessionData: current };
    reusePreviousProfile({
      commandLine: { hasSwitch: name => explicit && name === 'user-data-dir' },
      getPath: key => paths[key],
      setPath: (key, value) => { paths[key] = value; }
    });
    return paths;
  }
  assert.equal(resolve().userData, current);
  await profile('Other');
  assert.equal(resolve().userData, current);
  const unrelated = await profile('Unrelated Local');
  await fs.writeFile(path.join(unrelated, 'local-store.json'), '{}');
  assert.equal(resolve().userData, current);
  const previous = await profile('Desktop Local');
  assert.deepEqual(resolve(), { userData: previous, sessionData: previous });
  const packaged = await profile('desktop-free-local');
  assert.deepEqual(resolve(), { userData: packaged, sessionData: packaged });
  assert.equal(resolve(true).userData, current);
  const ambiguous = await profile('second-free-local');
  assert.equal(resolve().userData, current);
  await fs.rm(ambiguous, { recursive: true });
  await profile('Postgirl');
  assert.equal(resolve().userData, current);
  assert.equal(await fs.readFile(path.join(packaged, 'local-store.json'), 'utf8'), saved);
});

test('desktop and package metadata use the same product and icon', () => {
  const manifest = require('../package.json');
  const lock = require('../package-lock.json');
  assert.equal(manifest.name, 'postgirl');
  assert.equal(manifest.productName, 'Postgirl');
  assert.equal(manifest.build.productName, manifest.productName);
  assert.equal(manifest.build.appId, 'local.postgirl.desktop');
  assert.equal(manifest.build.icon, 'renderer/postgirl.png');
  assert.equal(manifest.build.linux.executableName, 'postgirl');
  assert.equal(manifest.build.win.executableName, 'Postgirl');
  assert.equal(lock.name, manifest.name);
  assert.equal(lock.packages[''].name, manifest.name);
});

test('Linux binds safeStorage to the previous name before ready, then restores the Postgirl display name', async t => {
  const { prepareProfile } = require('../backend/profile.cjs');
  const root = await makeTempDir('postgirl-identity-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const previous = path.join(root, 'desktop-free-local');
  await fs.mkdir(previous);
  await fs.writeFile(path.join(previous, 'local-store.json'), saved);
  const paths = { userData: path.join(root, 'Postgirl') };
  let name = 'Postgirl';
  const switches = new Set();
  const app = {
    commandLine: { hasSwitch: flag => switches.has(flag) },
    getName: () => name, setName: value => { name = value; },
    getPath: key => paths[key], setPath: (key, value) => { paths[key] = value; }
  };
  const restore = prepareProfile(app, 'linux');
  assert.equal(name, 'desktop-free-local');
  assert.equal(paths.userData, previous);
  restore();
  assert.equal(name, 'Postgirl');
  assert.equal(paths.sessionData, previous);
  assert.equal(prepareProfile(app, 'win32'), undefined);
  switches.add('postgirl-keyring');
  assert.equal(prepareProfile(app, 'linux'), undefined);
  assert.equal(name, 'Postgirl');
  switches.delete('postgirl-keyring');
  switches.add('user-data-dir');
  paths.userData = path.join(root, 'isolated');
  assert.equal(prepareProfile(app, 'linux'), undefined);
  assert.equal(paths.userData, path.join(root, 'isolated'));
});
