const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { README, FORMAT, INVALID, validate, MAX_BYTES, MAX_FILES } = require('./workspace-format.cjs');
const { normalizeImportFields } = require('./import-metadata.cjs');
const { validateRemote } = require('./git.cjs');

const invalid = () => new Error(INVALID);
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The first local workspace format used a producer-specific tag. Require
// the matching fixed README and the same complete v1 tree validation.
function workspaceReadme(format) {
  if (format === FORMAT) return README;
  const legacy = typeof format === 'string' && /^([a-z][a-z0-9]{0,39})-local-workspace$/.exec(format);
  if (!legacy) throw invalid();
  const producer = legacy[1];
  return README.replaceAll('Postgirl', producer[0].toUpperCase() + producer.slice(1) + ' Local');
}

function command(cwd, args, { input = '', env = {}, optional = false, batch = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
      '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args], {
      cwd, windowsHide: true, timeout: 45000, encoding: 'buffer', maxBuffer: batch ? MAX_BYTES + 4 * 1024 * 1024 : 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', ...env }
    }, (error, stdout, stderr) => {
      if (error && optional && error.code === 1) return resolve('');
      if (error) {
        const message = stderr.toString().trim().replace(/(https?:\/\/)[^\s/@]+@/gi, '$1').slice(0, 1200);
        return reject(new Error(error.code === 'ENOENT' ? 'Git is not installed or unavailable.' : message || 'Git operation failed or timed out.'));
      }
      resolve(batch ? stdout : stdout.toString('utf8').trimEnd());
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function folder(directory, create = false) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\r\n\0]/.test(directory)) {
    throw new Error('Choose an absolute workspace folder path.');
  }
  if (create) await fs.mkdir(directory, { recursive: true });
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw invalid();
  return root;
}

function repository(directory) {
  const git = (args, options) => command(directory, args, options);
  async function head() {
    const result = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], { optional: true });
    if (result && !OID.test(result)) throw invalid();
    return result;
  }
  async function branch() {
    const name = await git(['symbolic-ref', '--short', '-q', 'HEAD'], { optional: true });
    if (!name || name.startsWith('-')) throw new Error('Choose a local Git branch before syncing.');
    return name;
  }
  async function inspect(create = false) {
    const entries = await fs.readdir(directory);
    if (!entries.length && create) await git(['init', '--quiet']);
    const metadata = await fs.lstat(path.join(directory, '.git')).catch(() => null);
    if (!metadata || metadata.isSymbolicLink()) throw invalid();
    if (await fs.realpath(await git(['rev-parse', '--show-toplevel'])) !== directory) throw invalid();
    const commit = await head();
    if (!commit && (!create || entries.some(name => name !== '.git') || await git(['show-ref'], { optional: true }))) throw invalid();
    return { commit, branch: await branch() };
  }
  async function clean(expected, expectedBranch) {
    if (await branch() !== expectedBranch || await head() !== expected) throw new Error('Git branch or HEAD changed. Retry synchronization.');
    if (await git(['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all'])) {
      throw new Error('Workspace folder has manual or uncommitted changes. Preserve them outside the repository before syncing.');
    }
    for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
      if (await git(['rev-parse', '-q', '--verify', ref], { optional: true })) throw new Error('Finish the existing Git operation first.');
    }
  }

  // Inspect the committed tree before updating any working files. Never check
  // out an unknown remote tree to find out whether it is a workspace.
  async function read(commit) {
    if (!OID.test(commit)) throw invalid();
    const tree = (await git(['ls-tree', '-rlz', commit])).split('\0').filter(Boolean);
    if (!tree.length || tree.length > MAX_FILES + 1) throw invalid();
    let size = 0;
    const entries = tree.map(line => {
      const match = line.match(/^100644 blob ([0-9a-f]+)\s+(\d+)\t([a-zA-Z0-9_.~/-]+)$/);
      if (!match || !OID.test(match[1]) || (size += Number(match[2])) > MAX_BYTES) throw invalid();
      return { oid: match[1], length: Number(match[2]), file: match[3] };
    });
    const data = await git(['cat-file', '--batch'], { input: entries.map(entry => entry.oid + '\n').join(''), batch: true });
    const files = {};
    let start = 0, readme;
    for (const { oid, length, file } of entries) {
      const end = data.indexOf(10, start);
      if (end < 0 || data.toString('utf8', start, end) !== `${oid} blob ${length}`) throw invalid();
      const text = data.toString('utf8', end + 1, end + 1 + length);
      start = end + length + 2;
      if (file === 'README.md') { readme = text; continue; }
      if (!file.endsWith('.json') || Object.hasOwn(files, file)) throw invalid();
      try { files[file] = JSON.parse(text); } catch { throw invalid(); }
    }
    const manifest = files['workspace.json'];
    if (readme !== workspaceReadme(manifest?.format)) throw invalid();
    manifest.format = FORMAT;
    try {
      for (const [file, doc] of Object.entries(files)) {
        if (file.startsWith('collections/')) normalizeImportFields(doc.collection || doc.folder || doc.request, Boolean(doc.folder));
        if (file.startsWith('history/')) normalizeImportFields(doc.record?.request);
      }
      validate(files);
    } catch { throw invalid(); }
    return files;
  }

  // Build a new tree outside the user's working directory, with a private
  // index. Only the final fast-forward touches the checked-out branch.
  async function commit(files, parents, message) {
    validate(files);
    // Keep an existing team's format on disk so older clones can read our
    // commits. For merges the last parent is the incoming remote branch.
    const parent = parents.at(-1);
    const format = parent ? JSON.parse(await git(['show', parent + ':workspace.json'])).format : FORMAT;
    const readme = workspaceReadme(format);
    if (format !== FORMAT) files = { ...files, 'workspace.json': { ...files['workspace.json'], format } };
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'postgirl-workspace-'));
    const root = path.join(tmp, 'tree');
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index'), GIT_WORK_TREE: root };
    try {
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'README.md'), readme);
      for (const [file, value] of Object.entries(files)) {
        const full = path.resolve(root, file);
        if (!full.startsWith(root + path.sep)) throw invalid();
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, JSON.stringify(value, null, 2) + '\n');
      }
      await git(['add', '--force', '--all', '--', '.'], { env });
      const tree = await git(['write-tree'], { env });
      const name = await git(['config', '--get', 'user.name'], { optional: true }) || 'Postgirl';
      const email = await git(['config', '--get', 'user.email'], { optional: true }) || 'workspace@localhost';
      const oid = await git(['-c', 'user.name=' + name, '-c', 'user.email=' + email,
        'commit-tree', tree, ...parents.filter(Boolean).flatMap(id => ['-p', id]), '-m', message]);
      if (!OID.test(oid)) throw invalid();
      return oid;
    } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  }
  async function advance(old, next, name) {
    await clean(old, name);
    await git(['merge', '--ff-only', '--no-edit', '--no-overwrite-ignore', next]);
  }
  async function origin() {
    const url = await git(['config', '--get-all', 'remote.origin.url'], { optional: true });
    if (!url) return '';
    validateRemote(url);
    const pushUrl = await git(['remote', 'get-url', '--push', '--all', 'origin']);
    if (pushUrl !== url || (await git(['remote', 'get-url', '--all', 'origin'])) !== url) {
      throw new Error('The fetch and push addresses must match for automatic sync.');
    }
    return url;
  }
  async function fetchTip(url, preferred, fixed = false) {
    validateRemote(url);
    const refs = await git(['ls-remote', '--symref', '--', url]);
    if (!refs) {
      // A local bare remote can have an unborn default branch different
      // from the default used by the desktop's Git installation.
      const unborn = path.isAbsolute(url) ? await command(url, ['symbolic-ref', '--short', '-q', 'HEAD'], { optional: true }) : '';
      return { branch: unborn || preferred, tip: '' };
    }
    const heads = refs.split('\n').map(line => line.split('\t')[1]).filter(ref => ref?.startsWith('refs/heads/'));
    const defaultName = refs.match(/^ref: refs\/heads\/([^\t]+)\tHEAD/m)?.[1];
    const target = heads.includes('refs/heads/' + preferred) ? preferred : !fixed && (defaultName || heads[0]?.slice(11));
    if (!target || target.startsWith('-')) throw invalid();
    await git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', url, 'refs/heads/' + target]);
    const tip = await git(['rev-parse', '--verify', 'FETCH_HEAD']);
    const files = await read(tip);
    return { branch: target, tip, files };
  }
  async function setOrigin(url) {
    const current = await origin();
    if (url === current) return;
    if (!url) await git(['remote', 'remove', 'origin']);
    else await git(current ? ['remote', 'set-url', 'origin', validateRemote(url)] : ['remote', 'add', 'origin', validateRemote(url)]);
  }
  async function push(oid, remoteBranch, expected) {
    if (await origin() !== expected) throw new Error('Git remote changed. Review the workspace connection.');
    await git(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', 'origin', oid + ':refs/heads/' + remoteBranch]);
  }
  const base = (a, b) => git(['merge-base', a, b], { optional: true });
  return { inspect, clean, head, branch, read, commit, advance, origin, fetchTip, setOrigin, push, base };
}

module.exports = { folder, repository };
