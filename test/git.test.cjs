const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { makeTempDir } = require('./helpers.cjs');
const { createGitService, parseStatus, safeRemote, validateRemote } = require('../backend/git.cjs');

const execFileAsync = promisify(execFile);
const git = (cwd, args) => execFileAsync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

async function configuredRepository(directory, service) {
  await fs.mkdir(directory, { recursive: true });
  await service.initialize(directory);
  await git(directory, ['config', 'user.name', 'Local Test']);
  await git(directory, ['config', 'user.email', 'local-test@example.invalid']);
}

test('Git status parser handles branch tracking, staged and working tree flags; remote URLs hide credentials', () => {
  const parsed = parseStatus('## feature/api...origin/feature/api [ahead 2, behind 1]\0MM staged-and-edited.txt\0A  staged.txt\0?? untracked.txt\0R  renamed.txt\0old-name.txt\0');
  assert.deepEqual({ branch: parsed.branch, ahead: parsed.ahead, behind: parsed.behind }, { branch: 'feature/api', ahead: 2, behind: 1 });
  assert.deepEqual(parsed.files.map(({ path: name, staged, changed, untracked }) => [name, staged, changed, untracked]), [
    ['staged-and-edited.txt', true, true, false], ['staged.txt', true, false, false],
    ['untracked.txt', false, true, true], ['renamed.txt', true, false, false]
  ]);
  assert.equal(safeRemote('https://user:password@git.example/repo.git'), 'https://git.example/repo.git');
  assert.equal(safeRemote('git@git.example:team/repo.git'), 'git@git.example:team/repo.git');
});

test('Git service initializes, stages, diffs, commits, branches, stashes and safely discards selected paths', async (t) => {
  const directory = await makeTempDir(); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const repo = path.join(directory, 'repo'); const service = createGitService();
  await configuredRepository(repo, service);
  const filename = 'file with spaces;$(touch should-not-exist).txt';
  await fs.writeFile(path.join(repo, filename), 'first line\n');
  let status = await service.status(repo);
  assert.equal(status.files[0].path, filename); assert.equal(status.files[0].untracked, true);
  status = await service.stage(repo, filename);
  assert.equal(status.files[0].staged, true);
  const stagedDiff = await service.diff(repo, filename, true);
  assert.match(stagedDiff.diff, /first line/); assert.equal(stagedDiff.truncated, false);
  status = await service.unstage(repo, filename);
  assert.equal(status.files[0].staged, false);
  await service.stage(repo, filename);
  await service.commit(repo, 'initial snapshot');
  assert.deepEqual((await service.status(repo)).files, []);

  await fs.writeFile(path.join(repo, filename), 'staged tracked change\n');
  status = await service.stage(repo, filename);
  assert.equal(status.files[0].staged, true);
  status = await service.unstage(repo, filename);
  assert.equal(status.files[0].staged, false);
  assert.equal(status.files[0].changed, true);
  assert.equal((await service.diff(repo, filename, true)).diff, '');
  await service.discard(repo, filename);

  status = await service.createBranch(repo, 'feature/local-work');
  assert.equal(status.branch, 'feature/local-work');
  await service.checkout(repo, status.branches.find((branch) => branch !== 'feature/local-work'));
  await service.deleteBranch(repo, 'feature/local-work');

  await fs.writeFile(path.join(repo, filename), 'unsaved change\n');
  const worktreeDiff = await service.diff(repo, filename);
  assert.match(worktreeDiff.diff, /unsaved change/);
  status = await service.stash(repo, 'keep for later');
  assert.deepEqual(status.files, []);
  await service.restoreStash(repo);
  assert.equal(await fs.readFile(path.join(repo, filename), 'utf8'), 'unsaved change\n');
  await service.discard(repo, filename);
  assert.equal(await fs.readFile(path.join(repo, filename), 'utf8'), 'first line\n');
  await fs.writeFile(path.join(repo, 'large.txt'), `${'x'.repeat(2 * 1024 * 1024 + 100)}\n`);
  await service.stage(repo, 'large.txt');
  const boundedDiff = await service.diff(repo, 'large.txt', true);
  assert.equal(boundedDiff.truncated, true);
  assert.ok(Buffer.byteLength(boundedDiff.diff) <= 2 * 1024 * 1024);
  await service.unstage(repo, 'large.txt'); await fs.rm(path.join(repo, 'large.txt'));
  await assert.rejects(service.stage(repo, '../outside.txt'), /stay inside the repository/);
  await assert.rejects(service.createBranch(repo, '--help'), /valid branch name/);
  await assert.rejects(service.status(directory), /not a git repository|Git command failed/i);
  await assert.rejects(service.status(path.join(repo, filename)), /must name a folder/);
  await assert.rejects(service.status(path.join(directory, 'missing')), /does not exist/);
  assert.equal(await fs.access(path.join(repo, 'should-not-exist')).then(() => true, () => false), false);
});

test('Git service fetches, fast-forward pulls and pushes only through the configured local remote', async (t) => {
  const directory = await makeTempDir(); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = createGitService(); const remote = path.join(directory, 'remote.git');
  const repo = path.join(directory, 'repo'); const clone = path.join(directory, 'clone');
  await fs.mkdir(remote); await git(remote, ['init', '--bare']);
  await configuredRepository(repo, service);
  await git(repo, ['remote', 'add', 'origin', remote]);
  await fs.writeFile(path.join(repo, 'base.txt'), 'base\n');
  await service.stage(repo, 'base.txt'); await service.commit(repo, 'base');
  const branch = (await service.status(repo)).branch;
  await git(repo, ['push', '--set-upstream', 'origin', branch]);
  assert.equal((await service.status(repo)).origin, remote);
  const fetched = await service.fetch(repo);
  assert.ok(fetched.status.branches.includes(branch));

  await git(directory, ['clone', remote, clone]);
  await git(clone, ['config', 'user.name', 'Remote Test']);
  await git(clone, ['config', 'user.email', 'remote-test@example.invalid']);
  await fs.writeFile(path.join(clone, 'remote.txt'), 'remote update\n');
  await git(clone, ['add', 'remote.txt']); await git(clone, ['commit', '-m', 'remote update']); await git(clone, ['push']);
  const behind = await service.fetch(repo);
  assert.equal(behind.status.behind, 1);
  const pulled = await service.pull(repo);
  assert.equal(pulled.status.behind, 0);
  assert.equal(await fs.readFile(path.join(repo, 'remote.txt'), 'utf8'), 'remote update\n');
  await fs.writeFile(path.join(repo, 'local.txt'), 'local update\n');
  await service.stage(repo, 'local.txt'); await service.commit(repo, 'local update');
  const pushed = await service.push(repo);
  assert.match(pushed.output, /main|master|feature/i);
  const remoteFiles = await git(clone, ['fetch', 'origin']);
  assert.equal(typeof remoteFiles.stdout, 'string');
});

test('Git service sets, replaces, and removes origin without contacting it', async (t) => {
  const directory = await makeTempDir(); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = createGitService(); const repo = path.join(directory, 'repo');
  const firstRemote = path.join(directory, 'first.git'); const nextRemote = path.join(directory, 'next.git');
  for (const remote of [firstRemote, nextRemote]) { await fs.mkdir(remote); await git(remote, ['init', '--bare']); }
  await configuredRepository(repo, service);

  let status = await service.setRemote(repo, firstRemote);
  assert.equal(status.origin, firstRemote);
  assert.equal((await git(repo, ['remote', 'get-url', 'origin'])).stdout.trim(), firstRemote);
  status = await service.setRemote(repo, nextRemote);
  assert.equal(status.origin, nextRemote);
  assert.equal((await git(repo, ['remote', 'get-url', 'origin'])).stdout.trim(), nextRemote);
  status = await service.removeRemote(repo);
  assert.equal(status.origin, '');
  assert.equal((await git(repo, ['remote'])).stdout.trim(), '');
  assert.equal((await service.removeRemote(repo)).origin, '');

  assert.equal(validateRemote('https://git.example.invalid/team/repo.git'), 'https://git.example.invalid/team/repo.git');
  assert.equal(validateRemote('ssh://git@git.example.invalid/team/repo.git'), 'ssh://git@git.example.invalid/team/repo.git');
  assert.equal(validateRemote('git@git.example.invalid:team/repo.git'), 'git@git.example.invalid:team/repo.git');
  await assert.rejects(service.setRemote(repo, 'https://user:secret@git.example.invalid/repo.git'), /Do not put credentials/);
  await assert.rejects(service.setRemote(repo, 'ssh://git:secret@git.example.invalid/repo.git'), /Do not put credentials/);
  await assert.rejects(service.setRemote(repo, '--upload-pack=malicious'), /cannot start with a dash/);
  await assert.rejects(service.setRemote(repo, 'https://git.example.invalid\n--upload-pack=bad'), /Enter a remote URL/);
  await assert.rejects(service.setRemote(repo, 'ftp://git.example.invalid/repo.git'), /scheme must be/);
});
