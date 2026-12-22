const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createPackage } = require('@electron/asar');
const { checkPackage } = require('../.github/quality/check-package.cjs');
const { ESLint } = require('eslint');
const { root, applicationFiles, qualityFiles } = require('../.github/quality/files.cjs');
const { baseBaseline, collectMetrics, checkBaseline } = require('../.github/quality/check-complexity.cjs');
const { missingFiles } = require('../.github/quality/check-coverage.cjs');

const file = 'backend/example.cjs';
const filePath = path.join(root, file);
const thresholds = { complexity: 20 };
const parse = messages => collectMetrics([{ filePath, messages }], [file], thresholds);

test('quality checks reject missing, duplicate, malformed and unexpected ESLint results', () => {
  const clean = { filePath, messages: [] };
  assert.throws(() => collectMetrics([], [file], thresholds), /Empty/);
  assert.throws(() => collectMetrics([clean], [file, 'other.js'], thresholds), /Missing/);
  assert.throws(() => collectMetrics([clean, clean], [file], thresholds), /duplicate/);
  assert.throws(() => collectMetrics([clean], ['other.js'], thresholds), /Unexpected/);
  assert.throws(() => parse([{ fatal: true, message: 'Parse error' }]), /Parse error/);
  assert.throws(() => parse([{ ruleId: 'complexity', message: 'Invalid message' }]), /Invalid message/);
  assert.throws(() => parse([{ ruleId: 'no-undef', message: 'Unknown variable' }]), /no-undef/);
});

test('budgets sum the excess per rule and file and allow reductions only', () => {
  const messages = [20, 23, 24].map((value, line) => ({ ruleId: 'complexity', line, message: 'complexity of ' + value }));
  const metrics = parse(messages);
  const old = { version: 1, thresholds, files: { [file]: { complexity: 8 } } };
  const lower = checkBaseline(metrics, old, thresholds);
  assert.equal(lower.files[file].complexity, 7);
  assert.deepEqual(checkBaseline(metrics, lower, thresholds), lower);
  assert.deepEqual(checkBaseline(parse([]), lower, thresholds).files, {});
  assert.throws(() => checkBaseline(metrics, old, { complexity: 30 }), /thresholds/);
  assert.throws(() => checkBaseline(metrics, { ...old, files: {} }, thresholds), /budget 7 exceeds 0/);
  assert.throws(() => checkBaseline(parse([...messages, messages[1]]), lower, thresholds), /exceeds 7/);
});

test('the installed ESLint reports complexity and correctness findings for the checked configuration', async () => {
  const { thresholds } = await import('../.github/quality/eslint.metrics.config.mjs');
  const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, '.github/quality/eslint.metrics.config.mjs') });
  const result = await eslint.lintText('module.exports = x => ' + Array(22).fill('x').join(' || ') + ';', { filePath });
  assert.equal(collectMetrics(result, [file], thresholds)[file].complexity.budget, 2);
  const invalid = await eslint.lintText('missingFunction();', { filePath });
  assert.throws(() => collectMetrics(invalid, [file], thresholds), /no-undef/);
});

test('coverage checks that even unloaded modules appear in LCOV, and quality checks include tooling', () => {
  assert.deepEqual(missingFiles('', [file]), [file]);
  assert.deepEqual(missingFiles('SF:' + filePath + '\r\nSF:main.cjs\n', [file, 'main.cjs', 'new.js']), ['new.js']);
  const sources = applicationFiles();
  const checked = qualityFiles();
  assert.ok(sources.includes('renderer/exchange.js'));
  assert.ok(sources.includes('backend/routes/exchange.cjs'));
  assert.ok(sources.every(source => checked.includes(source)));
  assert.ok(checked.includes('.github/quality/eslint.metrics.config.mjs'));
  assert.ok(checked.includes('test/quality.test.cjs'));
});

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'postgirl-quality-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('PR comparisons read the target commit even when the working baseline was increased', async t => {
  const cwd = await tempDir(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Tests', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '--object-format=sha1');
  git('commit', '--allow-empty', '-qm', 'Initial commit');
  assert.equal(baseBaseline(git('rev-parse', 'HEAD'), cwd), null);
  const baseline = path.join(cwd, '.github/quality/baseline.json');
  const previous = { version: 1, thresholds, files: {} };
  await fs.mkdir(path.dirname(baseline), { recursive: true });
  await fs.writeFile(baseline, JSON.stringify(previous));
  git('add', '.github/quality/baseline.json');
  git('commit', '-qm', 'Add checks');
  const sha = git('rev-parse', 'HEAD');
  await fs.writeFile(baseline, JSON.stringify({ ...previous, files: { [file]: { complexity: 3 } } }));
  const base = baseBaseline(sha, cwd);
  assert.deepEqual(base, previous);
  assert.throws(() => checkBaseline(parse([{ ruleId: 'complexity', message: 'complexity of 23' }]), base, thresholds), /exceeds 0/);
  assert.throws(() => baseBaseline('HEAD', cwd), /Invalid quality base/);
});

test('the package check detects stale and absent files in nested application directories', async t => {
  const cwd = await tempDir(t);
  const source = path.join(cwd, 'source');
  const output = path.join(cwd, 'output');
  await fs.mkdir(path.join(output, 'resources'), { recursive: true });
  for (const file of ['postgirl', 'LICENSE.electron.txt', 'LICENSES.chromium.html']) {
    await fs.writeFile(path.join(output, file), 'test', { mode: 0o755 });
  }
  await fs.mkdir(path.join(source, 'backend/routes'), { recursive: true });
  await fs.mkdir(path.join(source, 'renderer'));
  for (const file of ['main.cjs', 'preload.cjs', 'backend/routes/example.cjs', 'renderer/index.html']) {
    await fs.writeFile(path.join(source, file), file);
  }
  await createPackage(source, path.join(output, 'resources/app.asar'));
  assert.equal(checkPackage(source, output), 4);
  await fs.writeFile(path.join(source, 'renderer/index.html'), 'different');
  assert.throws(() => checkPackage(source, output), /Packaged file differs/);
  await fs.writeFile(path.join(source, 'backend/routes/new.cjs'), 'new');
  assert.throws(() => checkPackage(source, output), /new.cjs/);
});

test('the project applies all seven complexity limits without file exceptions', async () => {
  const baseline = require('../.github/quality/baseline.json');
  const { thresholds } = await import('../.github/quality/eslint.metrics.config.mjs');
  assert.deepEqual(baseline.thresholds, thresholds);
  assert.equal(Object.keys(thresholds).length, 7);
  assert.deepEqual(baseline.files, {});
});
