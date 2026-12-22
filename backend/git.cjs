const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

function redactCredentials(text) {
  return String(text || '').replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[credentials]@');
}

function safeRemote(value) {
  const text = String(value || '').trim();
  try {
    const url = new URL(text);
    if (url.username || url.password) { url.username = ''; url.password = ''; }
    return url.toString();
  } catch { return redactCredentials(text); }
}

function validateRemote(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\0\r\n]/.test(value)) {
    throw new Error('Enter a remote URL or absolute local path up to 2048 characters.');
  }
  const text = value.trim();
  if (text.startsWith('-')) throw new Error('Remote URL cannot start with a dash.');
  if (path.isAbsolute(text)) return text;
  if (/[?#]/.test(text)) throw new Error('Remote URLs must not contain query parameters or fragments.');
  if (/^[^\s/@:]+@[^\s/:]+:[^\s]+$/.test(text)) return text;
  let url;
  try { url = new URL(text); }
  catch { throw new Error('Remote must be an HTTPS, SSH, Git, file URL, SCP-style SSH address, or absolute local path.'); }
  if (!['https:', 'ssh:', 'git:', 'file:'].includes(url.protocol)) {
    throw new Error('Remote URL scheme must be HTTPS, SSH, Git, or file.');
  }
  if (url.password || (url.username && url.protocol !== 'ssh:')) throw new Error('Do not put credentials in the remote URL; configure a Git credential helper or SSH key.');
  if (url.protocol !== 'file:' && !url.hostname) throw new Error('Remote URL must include a host name.');
  return text;
}

function parseStatus(output) {
  const fields = String(output || '').split('\0');
  const branchLine = fields.shift() || '';
  const branchText = branchLine.startsWith('## ') ? branchLine.slice(3) : '';
  const branch = branchText.startsWith('No commits yet on ') ? branchText.slice('No commits yet on '.length).split('...')[0]
    : branchText.startsWith('Initial commit on ') ? branchText.slice('Initial commit on '.length).split('...')[0]
      : branchText.split('...')[0].split(' ')[0] || '(detached HEAD)';
  const ahead = Number(branchText.match(/\[ahead (\d+)/)?.[1] || 0);
  const behind = Number(branchText.match(/(?:\[|,\s*)behind (\d+)/)?.[1] || 0);
  const files = [];
  for (let index = 0; index < fields.length; index++) {
    const record = fields[index];
    if (!record) continue;
    const status = record.slice(0, 2);
    const file = record.slice(3);
    if (!file) continue;
    files.push({ path: file, indexStatus: status[0], worktreeStatus: status[1], staged: status[0] !== ' ' && status[0] !== '?', changed: status[1] !== ' ', untracked: status === '??' });
    if (status.includes('R') || status.includes('C')) index++;
  }
  return { branch, ahead, behind, files };
}

// Keep the raw command and stderr out of errors passed to API callers.
function gitCommandError(error) {
  if (error.code === 'ENOENT') return new Error('Git is not installed or is not available on PATH.');
  const details = redactCredentials(error.stderr || error.message).trim().slice(0, 4000);
  return new Error(details || 'Git command failed.');
}

function createGitService() {
  async function absoluteDirectory(input) {
    if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw new Error('Choose a repository folder using an absolute path.');
    if (!path.isAbsolute(input)) throw new Error('Repository path must be absolute.');
    let resolved;
    try { resolved = await fs.realpath(input); }
    catch { throw new Error('Repository folder does not exist or is not accessible.'); }
    const info = await fs.stat(resolved);
    if (!info.isDirectory()) throw new Error('Repository path must name a folder.');
    return resolved;
  }

  async function git(directory, args, options = {}) {
    const cwd = await absoluteDirectory(directory);
    try {
      const result = await execFileAsync('git', args, {
        cwd, encoding: 'utf8', timeout: options.timeout || 120000,
        maxBuffer: options.maxBuffer || 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
      });
      return { cwd, stdout: result.stdout || '', stderr: result.stderr || '' };
    } catch (error) {
      throw gitCommandError(error);
    }
  }

  async function repository(directory) {
    const input = await absoluteDirectory(directory);
    const result = await git(input, ['rev-parse', '--show-toplevel']);
    return fs.realpath(result.stdout.trim());
  }

  async function status(directory) {
    const root = await repository(directory);
    const [statusResult, branchesResult, originResult] = await Promise.all([
      git(root, ['status', '--porcelain=v1', '-z', '--branch']),
      git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
      git(root, ['remote', 'get-url', 'origin']).catch(() => ({ stdout: '' }))
    ]);
    return {
      root, ...parseStatus(statusResult.stdout), origin: safeRemote(originResult.stdout),
      branches: branchesResult.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
    };
  }

  async function initialize(directory) {
    const target = await absoluteDirectory(directory);
    await git(target, ['init']);
    return status(target);
  }

  function pathspec(input) {
    if (typeof input !== 'string' || !input || input.includes('\0') || input.includes('\n') || input.includes('\r')) throw new Error('Select a valid repository-relative file path.');
    const value = input.replace(/\\/g, '/');
    if (value.startsWith('/') || /^[A-Za-z]:\//.test(value) || value.split('/').some((part) => part === '..' || part === '.')) throw new Error('File path must stay inside the repository.');
    return `:(literal)${value}`;
  }

  async function validateBranch(directory, branch) {
    if (typeof branch !== 'string' || !branch.trim() || branch.length > 200 || branch.startsWith('-')) throw new Error('Enter a valid branch name.');
    const value = branch.trim();
    await git(directory, ['check-ref-format', '--branch', value]);
    return value;
  }

  return {
    status,
    async initialize(directory) { return initialize(directory); },
    async diff(directory, file, staged = false) {
      const root = await repository(directory);
      const args = ['diff', '--no-ext-diff', '--no-textconv', ...(staged ? ['--cached'] : []), '--'];
      if (file) args.push(pathspec(file));
      const result = await git(root, args, { maxBuffer: 8 * 1024 * 1024 });
      const truncated = Buffer.byteLength(result.stdout) > MAX_DIFF_BYTES;
      return { diff: truncated ? Buffer.from(result.stdout).subarray(0, MAX_DIFF_BYTES).toString('utf8') : result.stdout, truncated };
    },
    async stage(directory, file) {
      const root = await repository(directory); await git(root, ['add', '--', pathspec(file)]); return status(root);
    },
    async unstage(directory, file) {
      const root = await repository(directory); const spec = pathspec(file);
      const current = await status(root); const entry = current.files.find((item) => item.path === file);
      if (!entry?.staged) return current;
      if (entry.indexStatus === 'A') await git(root, ['rm', '--cached', '--', spec]);
      else await git(root, ['restore', '--staged', '--', spec]);
      return status(root);
    },
    async discard(directory, file) {
      const root = await repository(directory); await git(root, ['restore', '--worktree', '--', pathspec(file)]); return status(root);
    },
    async commit(directory, message) {
      if (typeof message !== 'string' || !message.trim() || message.length > 10000) throw new Error('Commit message must contain 1 to 10000 characters.');
      const root = await repository(directory); const result = await git(root, ['commit', '-m', message]);
      return { output: result.stdout.trim(), status: await status(root) };
    },
    async createBranch(directory, branch) {
      const root = await repository(directory); const name = await validateBranch(root, branch);
      await git(root, ['switch', '-c', name]); return status(root);
    },
    async checkout(directory, branch) {
      const root = await repository(directory); const name = await validateBranch(root, branch);
      await git(root, ['switch', '--', name]); return status(root);
    },
    async deleteBranch(directory, branch) {
      const root = await repository(directory); const name = await validateBranch(root, branch);
      await git(root, ['branch', '-d', '--', name]); return status(root);
    },
    async setRemote(directory, remote) {
      const root = await repository(directory);
      const target = validateRemote(remote);
      const existing = await git(root, ['remote', 'get-url', 'origin']).catch(() => ({ stdout: '' }));
      if (existing.stdout.trim()) await git(root, ['remote', 'set-url', 'origin', target]);
      else await git(root, ['remote', 'add', 'origin', target]);
      return status(root);
    },
    async removeRemote(directory) {
      const root = await repository(directory);
      const existing = await git(root, ['remote', 'get-url', 'origin']).catch(() => ({ stdout: '' }));
      if (existing.stdout.trim()) await git(root, ['remote', 'remove', 'origin']);
      return status(root);
    },
    async stash(directory, message = '') {
      const root = await repository(directory);
      const args = ['stash', 'push', '--include-untracked'];
      if (String(message).trim()) args.push('--message', String(message).slice(0, 500));
      await git(root, args); return status(root);
    },
    async restoreStash(directory) {
      const root = await repository(directory); await git(root, ['stash', 'pop']); return status(root);
    },
    async fetch(directory) {
      const root = await repository(directory); const result = await git(root, ['fetch', '--prune']);
      return { output: redactCredentials(result.stdout.trim() || result.stderr.trim()), status: await status(root) };
    },
    async pull(directory) {
      const root = await repository(directory); const result = await git(root, ['pull', '--ff-only']);
      return { output: redactCredentials(result.stdout.trim() || result.stderr.trim()), status: await status(root) };
    },
    async push(directory) {
      const root = await repository(directory); const result = await git(root, ['push']);
      return { output: redactCredentials(result.stdout.trim() || result.stderr.trim()), status: await status(root) };
    }
  };
}

module.exports = { createGitService, parseStatus, safeRemote, validateRemote };
