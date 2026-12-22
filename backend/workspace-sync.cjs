const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { createHash } = require('node:crypto');
const { id, now } = require('./store.cjs');
const { validateRemote } = require('./git.cjs');
const { folder, repository } = require('./workspace-git.cjs');
const { snapshot, validate, install, decode, INVALID } = require('./workspace-format.cjs');
const { mergeSnapshots } = require('./workspace-merge.cjs');

const RETRY = 'Workspace changed during sync. Synchronization will retry.';
function normalize(files) {
  validate(files);
  const manifest = files['workspace.json'];
  return snapshot({ ...decode(files, manifest.id), workspaces: [manifest] }, manifest.id);
}

function createSynchronizer({ store, find, info, checkIdentity }) {
  function guard(link, before) {
    if (find(link.workspaceId) !== link || !same(snapshot(store.state, link.workspaceId, link.repositoryId), before)) {
      throw new Error(RETRY);
    }
  }

  // Never publish a decision based on an outdated diff.
  function combine(link, base, left, right, oid, resolution) {
    const result = mergeSnapshots(base, left, right);
    if (!result.conflicts.length) {
      if (resolution) throw new Error('The conflict has changed. Refresh the comparison.');
      return result.merged;
    }
    const token = createHash('sha256').update(JSON.stringify([link.head, oid, result.conflicts])).digest('hex');
    info(link.workspaceId).pending = { token, conflicts: result.conflicts };
    if (!resolution) return null;
    if (token !== resolution.token) throw new Error('The conflict has changed. Refresh the comparison.');
    const decided = mergeSnapshots(base, left, right, resolution.choices || {});
    if (decided.conflicts.length) throw new Error('Choose a version for each conflict.');
    return decided.merged;
  }

  async function apply(link, repo, old, target, before, next) {
    guard(link, before);
    if (old !== target) await repo.advance(old, target, link.branch);
    guard(link, before);
    const changed = !same(before, next);
    const state = store.state;
    const previousHead = link.head;
    const previousId = link.repositoryId;
    const previous = changed ? snapshot(state, link.workspaceId, previousId, true) : null;
    if (changed) install(state, link.workspaceId, next);
    link.head = target;
    link.repositoryId = next['workspace.json'].id;
    try { await store.save(false); }
    catch (error) {
      link.head = previousHead;
      link.repositoryId = previousId;
      if (changed) install(state, link.workspaceId, previous);
      throw error;
    }
    if (changed) info(link.workspaceId).revision++;
    info(link.workspaceId).pending = null;
  }

  async function localCommit(link, repo, resolution) {
    const current = await repo.inspect();
    const disk = await repo.read(current.commit);
    if (disk['workspace.json'].id !== link.repositoryId || current.branch !== link.branch) {
      throw new Error('The checked-out workspace or branch has changed. Restore the original checkout.');
    }
    await repo.clean(current.commit, link.branch);
    const before = snapshot(store.state, link.workspaceId, link.repositoryId);
    let next = before;
    if (current.commit !== link.head) {
      const base = await repo.read(link.head);
      next = combine(link, base, before, disk, current.commit, resolution);
      if (!next) return null;
      next = normalize(next);
    }
    const head = same(next, disk) ? current.commit : await repo.commit(next, [current.commit], 'Save workspace changes');
    if (head !== link.head || !same(before, next)) await apply(link, repo, current.commit, head, before, next);
    return { files: next, head };
  }

  async function mergeUpstream({ local, upstream, repo, link, resolution }) {
    let finalHead = local.head;
    const { tip, files } = upstream;
    if (tip && tip !== local.head) {
      const ancestor = await repo.base(local.head, tip);
      if (link.published && (!ancestor || files['workspace.json'].id !== link.repositoryId)) {
        throw new Error('The remote workspace or its history changed. Review the remote before reconnecting.');
      }
      if (ancestor === local.head) {
        if (resolution) throw new Error('The conflict has changed. Refresh the comparison.');
        await apply(link, repo, local.head, tip, local.files, files);
        finalHead = tip;
      } else if (ancestor !== tip) {
        const base = ancestor ? await repo.read(ancestor) : {};
        if (!ancestor) {
          // Explicitly connecting independent local and shared repositories
          // imports both sets of records under the remote workspace identity.
          base['workspace.json'] = local.files['workspace.json'];
          base['globals.json'] = { id: local.files['globals.json'].id, values: [] };
        }
        const combined = combine(link, base, local.files, files, tip, resolution);
        if (!combined) return;
        const merged = normalize(combined);
        finalHead = await repo.commit(merged, [local.head, tip], 'Merge workspace changes');
        await apply(link, repo, local.head, finalHead, local.files, merged);
      }
    }
    return finalHead;
  }

  async function publish({ workspaceId, link, finalHead, repo, upstream, url }) {
    if (find(workspaceId) !== link) throw new Error(RETRY);
    if (finalHead !== upstream.tip) {
      await repo.clean(finalHead, link.branch);
      await repo.push(finalHead, upstream.branch, url);
    }
    info(workspaceId).pending = null;
    if (!link.published || link.remoteBranch !== upstream.branch) {
      link.published = true;
      link.remoteBranch = upstream.branch;
      await store.save(false);
    }
  }

  async function synchronize(link, { remote, resolution, localOnly = false, fetched } = {}) {
    const { workspaceId, directory } = link;
    const repo = repository(directory);
    const local = await localCommit(link, repo, resolution);
    if (!local || localOnly) return;
    const current = await repo.origin();
    if (remote === undefined && current !== link.remote) {
      throw new Error('Git origin changed outside Postgirl. Review and reconnect the remote.');
    }
    const url = remote === undefined ? link.remote : remote;
    if (!url) {
      const disconnected = Boolean(current || link.remote);
      if (current) await repo.setOrigin('');
      link.remote = ''; link.remoteBranch = link.branch; link.published = false;
      info(workspaceId).pending = null;
      if (disconnected) await store.save(false);
      return;
    }
    const upstream = fetched || await repo.fetchTip(url, remote === undefined ? link.remoteBranch : link.branch,
      remote === undefined && link.published);
    if (upstream.error) throw upstream.error;
    guard(link, local.files);
    if (upstream.files) checkIdentity(upstream.files['workspace.json'].id, workspaceId);
    if (remote !== undefined) {
      await repo.setOrigin(url);
      link.remote = url;
      link.remoteBranch = upstream.branch;
      link.published = false;
      await store.save(false);
    }
    const finalHead = await mergeUpstream({ local, upstream, repo, link, resolution });
    if (finalHead) await publish({ workspaceId, link, finalHead, repo, upstream, url });
  }

  return synchronize;
}

function createAttachmentHandler({ store, links, find, checkIdentity, run }) {
  async function readClone(repo, { commit, branch }, url) {
    const files = await repo.read(commit);
    try { await repo.clean(commit, branch); } catch { throw new Error(INVALID + ' Check for manual changes.'); }
    const workspaceId = files['workspace.json'].id;
    checkIdentity(workspaceId);
    let fetched;
    if (url) {
      try {
        fetched = await repo.fetchTip(url, branch, true);
        if (fetched.files && fetched.files['workspace.json'].id !== workspaceId) throw new Error(INVALID);
      } catch (error) {
        if (error.message === INVALID) throw error;
        // A valid clone is usable while its origin is unavailable.
        fetched = { error };
      }
    }
    return { files, workspaceId, fetched, commit };
  }

  async function initializeRepository({ repo, checkout, url, workspaceId, mode, name, state }) {
    const { branch } = checkout;
    if (checkout.commit) {
      await repo.read(checkout.commit);
      throw new Error('This folder already contains a workspace. Use Add clone or choose an empty folder.');
    }
    let files, fetched;
    if (url) fetched = await repo.fetchTip(url, branch);
    if (fetched?.files) checkIdentity(fetched.files['workspace.json'].id, workspaceId);
    if (mode === 'create') {
      const ws = { id: workspaceId, name: name.trim(), createdAt: now() };
      files = snapshot({ workspaces: [ws], globals: [{ id: id(), workspaceId, values: [] }] }, workspaceId);
    } else files = snapshot(state, workspaceId);
    const commit = await repo.commit(files, [], 'Initialize Postgirl workspace');
    await repo.advance('', commit, branch);
    if (url) await repo.setOrigin(url);
    return { fetched, workspaceId, files, commit };
  }

  async function inspectRepository(repo, importing, remote) {
    let checkout;
    try { checkout = await repo.inspect(!importing); }
    catch (error) { throw error.message.includes('Git is not installed') ? error : new Error(INVALID); }
    const currentRemote = await repo.origin();
    const url = !importing && remote?.trim() ? validateRemote(remote) : currentRemote;
    return { checkout, url };
  }

  async function attach(workspaceId, { directory, remote, name }, mode) {
    const state = store.state;
    if (mode === 'share' && find(workspaceId)) throw new Error('This workspace already has a Git repository.');
    const importing = mode === 'import';
    if (mode === 'create' && (typeof name !== 'string' || !name.trim())) throw new Error('Enter a workspace name.');
    const newId = mode === 'create' ? id() : workspaceId;
    const defaultFolder = !importing && store.filePath && path.join(path.dirname(store.filePath), 'workspaces', newId);
    const root = await folder(directory || defaultFolder, !importing);
    if (links().some(entry => entry.directory === root)) throw new Error('This workspace folder has already been added.');
    const repo = repository(root);
    const { checkout, url } = await inspectRepository(repo, importing, remote);
    const { branch } = checkout;
    const prepared = importing
      ? await readClone(repo, checkout, url)
      : await initializeRepository({ repo, checkout, url, workspaceId: newId, mode, name, state });
    const { files, fetched, commit } = prepared;
    workspaceId = prepared.workspaceId;
    if (store.state !== state || (mode === 'share' && !state.workspaces.some(item => item.id === workspaceId))) throw new Error(RETRY);
    const link = { workspaceId, branch, remoteBranch: branch, remote: url, directory: root, head: commit,
      repositoryId: files['workspace.json'].id, published: importing && Boolean(url) };
    const previous = { ...state };
    try {
      if (mode !== 'share') {
        state.workspaces = state.workspaces.slice();
        install(state, workspaceId, files);
        state.activeWorkspaceId = workspaceId;
        state.activeEnvironmentId = null;
      }
      state.gitWorkspaces = [...links(), link];
      await store.save(false);
    } catch (error) {
      Object.assign(state, previous);
      state.gitWorkspaces = previous.gitWorkspaces || [];
      throw error;
    }
    return run(workspaceId, { fetched });
  }

  return attach;
}

function createWorkspaceSync(store, { intervalMs = 45000, debounceMs = 600, automatic = true } = {}) {
  const activity = new Map();
  const running = new Map();
  let stopped = false, timer, scheduled;
  const links = () => store.state.gitWorkspaces || [];
  const find = workspaceId => links().find(item => item.workspaceId === workspaceId);
  function checkIdentity(repositoryId, workspaceId) {
    if (store.state.workspaces.some(item => item.id === repositoryId && item.id !== workspaceId)
      || links().some(item => item.repositoryId === repositoryId && item.workspaceId !== workspaceId)) {
      throw new Error('This workspace has already been added.');
    }
  }
  function info(workspaceId) {
    if (!activity.has(workspaceId)) activity.set(workspaceId, { revision: 0 });
    return activity.get(workspaceId);
  }
  function status(workspaceId, details = false) {
    const link = find(workspaceId);
    if (!link) return null;
    const { pending, revision, error, lastSync, busy } = info(workspaceId);
    return {
      workspaceId, directory: link.directory, branch: link.branch, remote: link.remote, remoteBranch: link.remoteBranch,
      head: link.head, revision, intervalMs, lastSync, busy: Boolean(busy), error: error || '',
      conflictCount: pending?.conflicts.length || 0, ...(details && pending ? pending : {})
    };
  }

  const synchronize = createSynchronizer({ store, find, info, checkIdentity });
  const attach = createAttachmentHandler({ store, links, find, checkIdentity, run });

  function run(workspaceId, options = {}) {
    const previous = running.get(workspaceId);
    if (previous) {
      if (options.periodic) return previous;
      return previous.catch(() => {}).then(() => run(workspaceId, options));
    }
    const link = find(workspaceId);
    if (!link) return Promise.reject(new Error('Choose a Git workspace.'));
    const job = info(workspaceId);
    job.busy = true;
    const task = synchronize(link, options).then(() => {
      job.error = '';
      if (!job.pending) job.lastSync = now();
    }).catch(error => {
      job.error = error.message;
      if (options.remote !== undefined || options.resolution) throw error;
    }).finally(() => {
      job.busy = false;
      running.delete(workspaceId);
    }).then(() => status(workspaceId, true));
    running.set(workspaceId, task);
    return task;
  }

  let attaching = Promise.resolve();
  function action(workspaceId, mode, body) {
    if (['import', 'share', 'create'].includes(mode)) {
      const task = attaching.then(() => attach(workspaceId, body, mode));
      attaching = task.catch(() => {});
      return task;
    }
    if (mode === 'sync') return run(workspaceId);
    if (mode === 'remote') return run(workspaceId, { remote: body.remote === '' ? '' : validateRemote(body.remote) });
    if (mode === 'resolve') return run(workspaceId, { resolution: body });
    throw new Error('Unknown workspace action.');
  }
  function syncAll(periodic = false, localOnly = false) {
    return Promise.allSettled(links().map(link => run(link.workspaceId, { periodic, localOnly })));
  }
  function schedule() {
    if (stopped || !automatic || !links().length) return;
    clearTimeout(scheduled);
    scheduled = setTimeout(() => syncAll(), debounceMs);
    scheduled.unref();
  }
  if (automatic) {
    timer = setInterval(() => syncAll(true), intervalMs);
    timer.unref();
    store.onSaved = schedule;
    schedule();
  }
  async function close() {
    stopped = true;
    clearInterval(timer); clearTimeout(scheduled);
    await attaching;
    await Promise.allSettled(running.values());
    if (automatic) await syncAll(false, true);
  }
  return { action, status, close };
}

module.exports = { createWorkspaceSync };
