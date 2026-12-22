const { editorSession } = require('../editor-session.cjs');
const { id, now } = require('../store.cjs');
const { scanSecrets } = require('../secrets.cjs');
const { createWorkspaceGlobals, ensureWorkspaceGlobals, normalizeGlobalsValues } = require('../globals.cjs');
const { readJson, sendJson } = require('../http.cjs');

function apiSpecSummary(spec, state) {
  return {
    id: spec.id, name: spec.name, version: spec.version || null, format: spec.format,
    createdAt: spec.createdAt, updatedAt: spec.updatedAt,
    collections: (state.collections || []).filter((item) => item.apiSpecId === spec.id && item.workspaceId === spec.workspaceId)
      .map(({ id: collectionId, name }) => ({ id: collectionId, name }))
  };
}

async function handleState({ req, res, route, state, workspaceId, shared }) {
  if (req.method === 'GET' && route === '/state') {
    const publicState = { ...state };
    publicState.collections = state.collections.filter((item) => item.workspaceId === workspaceId);
    publicState.flows = state.flows.filter((item) => item.workspaceId === workspaceId);
    publicState.environments = state.environments.filter((item) => item.builtIn || item.workspaceId === workspaceId);
    publicState.globals = state.globals.filter((item) => item.workspaceId === workspaceId);
    publicState.history = state.history.filter((item) => item.workspaceId === workspaceId);
    publicState.apiSpecs = (state.apiSpecs || []).filter((item) => item.workspaceId === workspaceId).map((item) => apiSpecSummary(item, state));
    delete publicState.performanceRuns;
    delete publicState.runnerRuns;
    delete publicState.editorSessions;
    delete publicState.gitWorkspaces;
    publicState.workspaceGit = shared.status(workspaceId);
    publicState.gitWorkspaceIds = (state.gitWorkspaces || []).map(link => link.workspaceId);
    publicState.editorSession = editorSession(state, workspaceId);
    publicState.headerPresets = (state.headerPresets || []).filter((item) => item.workspaceId === workspaceId)
      .map(({ id, name, headers }) => ({ id, name, count: headers.length }));
    if (publicState.activeEnvironmentId && !publicState.environments.some((item) => item.id === publicState.activeEnvironmentId && !item.builtIn)) {
      publicState.activeEnvironmentId = null;
    }
    publicState.mcpServers = (state.mcpServers || []).map((server) => ({
      id: server.id, name: server.name, transport: server.transport,
      command: server.command, args: server.args, cwd: server.cwd, url: server.url,
      hasEnvironment: Object.keys(server.env || {}).length > 0,
      hasHeaders: Object.keys(server.headers || {}).length > 0
    }));
    return sendJson(res, 200, publicState);
  }
}

async function handleSync({ req, res, url, route, workspaceId, shared }) {
  if (route === '/workspace-git' && req.method === 'GET') {
    return sendJson(res, 200, shared.status(workspaceId, url.searchParams.get('details') === '1') || {});
  }
  if (route.startsWith('/workspace-git/') && req.method === 'POST') {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (body.workspaceId !== workspaceId) return sendJson(res, 409, { error: 'Workspace changed.' });
    try {
      return sendJson(res, 200, await shared.action(workspaceId, route.slice('/workspace-git/'.length), body));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

const gitActions = {
  'status': (git, directory) => git.status(directory),
  'init': (git, directory) => git.initialize(directory),
  'diff': (git, directory, body) => git.diff(directory, body.file, body.staged === true),
  'stage': (git, directory, body) => git.stage(directory, body.file),
  'unstage': (git, directory, body) => git.unstage(directory, body.file),
  'discard': (git, directory, body) => git.discard(directory, body.file),
  'commit': (git, directory, body) => git.commit(directory, body.message),
  'branch/create': (git, directory, body) => git.createBranch(directory, body.branch),
  'branch/checkout': (git, directory, body) => git.checkout(directory, body.branch),
  'branch/delete': (git, directory, body) => git.deleteBranch(directory, body.branch),
  'remote/set': (git, directory, body) => git.setRemote(directory, body.remote),
  'remote/remove': (git, directory) => git.removeRemote(directory),
  'stash': (git, directory, body) => git.stash(directory, body.message),
  'stash/restore': (git, directory) => git.restoreStash(directory),
  'fetch': (git, directory) => git.fetch(directory),
  'pull': (git, directory) => git.pull(directory),
  'push': (git, directory) => git.push(directory)
};

async function handleGit({ req, res, route, gitService }) {
  if (route.startsWith('/git/')) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    const action = route.slice('/git/'.length);
    try {
      const body = await readJson(req, 1024 * 1024);
      const directory = body.directory;
      if (!Object.hasOwn(gitActions, action)) return sendJson(res, 404, { error: 'Unknown Git operation.' });
      return sendJson(res, 200, await gitActions[action](gitService, directory, body));
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
}

async function handleWorkspaces({ req, res, route, store, state }) {
  if (req.method === 'DELETE') return deleteWorkspace({ req, res, route, store, state });
  if (req.method === 'POST' && route === '/workspaces') {
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    if (!name) return sendJson(res, 400, { error: 'Workspace name is required' });
    const workspace = { id: id(), name, createdAt: now() };
    await store.update(state, {
      workspaces: [...state.workspaces, workspace],
      globals: [...state.globals, createWorkspaceGlobals(workspace.id)],
      activeWorkspaceId: workspace.id,
      activeEnvironmentId: null
    });
    return sendJson(res, 201, workspace);
  }
  if (req.method === 'PATCH' && route.startsWith('/workspaces/')) {
    const workspace = state.workspaces.find((item) => item.id === route.split('/')[2]);
    if (!workspace) return sendJson(res, 404, { error: 'Workspace not found' });
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    if (!name) return sendJson(res, 400, { error: 'Workspace name is required' });
    await store.update(workspace, { name });
    return sendJson(res, 200, workspace);
  }
  if (req.method === 'POST' && route === '/workspace/active') {
    const body = await readJson(req);
    if (!state.workspaces.some((item) => item.id === body.workspaceId)) return sendJson(res, 404, { error: 'Workspace not found' });
    await store.update(state, { activeWorkspaceId: body.workspaceId, activeEnvironmentId: null });
    return sendJson(res, 200, { ok: true, activeWorkspaceId: state.activeWorkspaceId });
  }
}

async function deleteWorkspace({ req, res, route, store, state }) {
  if (req.method === 'DELETE' && route.startsWith('/workspaces/')) {
    const targetId = route.split('/')[2];
    const index = state.workspaces.findIndex((item) => item.id === targetId);
    if (index < 0) return sendJson(res, 404, { error: 'Workspace not found' });
    if (state.workspaces.length === 1) return sendJson(res, 400, { error: 'At least one workspace must remain' });
    const workspaces = state.workspaces.filter(item => item.id !== targetId);
    const changes = {
      workspaces,
      environments: state.environments.filter(item => item.builtIn || item.workspaceId !== targetId)
    };
    const scoped = [
      'gitWorkspaces', 'collections', 'flows', 'globals', 'history',
      'editorSessions', 'headerPresets', 'runnerRuns', 'performanceRuns', 'apiSpecs'
    ];
    for (const key of scoped) changes[key] = (state[key] || []).filter(item => item.workspaceId !== targetId);
    if (state.activeWorkspaceId === targetId) {
      changes.activeWorkspaceId = workspaces[Math.min(index, workspaces.length - 1)].id;
      changes.activeEnvironmentId = null;
    }
    await store.update(state, changes);
    return sendJson(res, 200, { ok: true, activeWorkspaceId: state.activeWorkspaceId });
  }
}

async function handleEnvironments({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'POST' && route === '/environments') {
    const body = await readJson(req);
    const environment = { id: id(), workspaceId, name: body.name || 'New Environment', values: [], createdAt: now() };
    await store.append(state.environments, environment);
    return sendJson(res, 201, environment);
  }
  if (req.method === 'PUT' && route.startsWith('/environments/')) {
    const environmentId = route.split('/')[2];
    const body = await readJson(req);
    const environment = state.environments.find((item) => item.id === environmentId && item.workspaceId === workspaceId);
    if (!environment || environment.builtIn) return sendJson(res, 404, { error: 'Environment not found' });
    await store.update(environment, {
      name: body.name || environment.name,
      values: Array.isArray(body.values) ? body.values : environment.values
    });
    return sendJson(res, 200, environment);
  }
  if (req.method === 'POST' && route === '/environment/active') {
    const body = await readJson(req);
    const environmentId = body.environmentId || null;
    if (environmentId && !state.environments.some((item) => item.id === environmentId && !item.builtIn && item.workspaceId === workspaceId)) {
      return sendJson(res, 404, { error: 'Environment not found' });
    }
    await store.update(state, { activeEnvironmentId: environmentId });
    return sendJson(res, 200, { ok: true });
  }
}

async function handleGlobals({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'GET' && route === '/globals') {
    return sendJson(res, 200, ensureWorkspaceGlobals(state, workspaceId));
  }
  if (req.method === 'PUT' && route === '/globals') {
    const body = await readJson(req);
    let values;
    try { values = normalizeGlobalsValues(body.values); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    const record = ensureWorkspaceGlobals(state, workspaceId);
    await store.update(record, { values, updatedAt: now() });
    return sendJson(res, 200, record);
  }
}

async function handleSession({ req, res, route, store, state, workspaceId }) {
  if (req.method === 'PUT' && route === '/editor-session') {
    const body = await readJson(req, 65536);
    if (body?.workspaceId !== workspaceId) return sendJson(res, 409, { error: 'Workspace changed.' });
    let session;
    try { session = editorSession(state, workspaceId, body); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    const previous = state.editorSessions || [];
    const updated = previous.filter((item) => item.workspaceId !== workspaceId).concat(session);
    await store.update(state, { editorSessions: updated }, false);
    return sendJson(res, 200, session);
  }
  if (req.method === 'DELETE' && (route === '/history' || route.startsWith('/history/'))) {
    const historyId = route === '/history' ? null : route.slice('/history/'.length);
    const previous = state.history;
    const updated = previous.filter((item) => item.workspaceId !== workspaceId || (historyId !== null && historyId !== item.id));
    if (historyId !== null && updated.length === previous.length) return sendJson(res, 404, { error: 'History entry not found.' });
    await store.update(state, { history: updated });
    return sendJson(res, 200, { deleted: previous.length - updated.length });
  }
}

async function handleSecretScan({ req, res, route, state, workspaceId }) {
  if (req.method === 'POST' && route === '/secret-scan') {
    const scoped = { ...state, collections: state.collections.filter((item) => item.workspaceId === workspaceId), environments: state.environments.filter((item) => item.builtIn || item.workspaceId === workspaceId), globals: state.globals.filter((item) => item.workspaceId === workspaceId), history: state.history.filter((item) => item.workspaceId === workspaceId) };
    return sendJson(res, 200, { findings: scanSecrets(scoped), scannedAt: now(), source: 'local' });
  }
}

module.exports = { apiSpecSummary, handleState, handleSync, handleGit, handleWorkspaces, handleEnvironments, handleGlobals, handleSession, handleSecretScan };
