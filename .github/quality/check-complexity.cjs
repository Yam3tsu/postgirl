const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { execFileSync, spawnSync } = require('node:child_process');
const { ESLint } = require('eslint');
const { root, qualityFiles } = require('./files.cjs');

const baselinePath = path.join(__dirname, 'baseline.json');
const patterns = {
  complexity: /complexity of (\d+)/,
  'max-depth': /nested too deeply \((\d+)\)/,
  'max-nested-callbacks': /nested callbacks \((\d+)\)/,
  'max-params': /parameters \((\d+)\)/,
  'max-statements': /statements \((\d+)\)/,
  'max-lines-per-function': /lines \((\d+)\)/,
  'max-lines': /lines \((\d+)\)/
};

function collectMetrics(report, expected, thresholds) {
  const remaining = new Set(expected);
  const files = {};
  if (!Array.isArray(report) || !report.length) throw new Error('Empty or invalid ESLint report.');
  for (const entry of report) {
    const file = path.relative(root, entry.filePath).split(path.sep).join('/');
    if (!remaining.delete(file)) throw new Error('Unexpected or duplicate ESLint result for ' + file);
    const buckets = {};
    for (const { ruleId, message, line, fatal } of entry.messages) {
      const match = !fatal && Object.hasOwn(patterns, ruleId) && patterns[ruleId].exec(message);
      if (!match) throw new Error(`${file}:${line} ${ruleId || 'ESLint'} ${message}`);
      const excess = Number(match[1]) - thresholds[ruleId];
      if (excess <= 0) continue;
      const bucket = buckets[ruleId] ||= { budget: 0, lines: [] };
      bucket.budget += excess;
      bucket.lines.push(line);
    }
    files[file] = buckets;
  }
  if (remaining.size) throw new Error('Missing ESLint results for ' + [...remaining].join(', '));
  return files;
}

function createBaseline(metrics, thresholds) {
  const files = {};
  for (const file of Object.keys(metrics).sort()) {
    const rules = {};
    for (const rule of Object.keys(thresholds)) {
      if (metrics[file][rule]) rules[rule] = metrics[file][rule].budget;
    }
    if (Object.keys(rules).length) files[file] = rules;
  }
  return { version: 1, thresholds, files };
}

function checkBaseline(metrics, previous, thresholds) {
  if (previous.version !== 1 || !isDeepStrictEqual(previous.thresholds, thresholds)) {
    throw new Error('Baseline version or thresholds differ from the ESLint configuration.');
  }
  const next = createBaseline(metrics, thresholds);
  const failures = [];
  for (const [file, rules] of Object.entries(next.files)) {
    for (const [rule, budget] of Object.entries(rules)) {
      const allowed = previous.files[file]?.[rule] ?? 0;
      if (!Number.isSafeInteger(allowed) || budget > allowed) {
        const lines = metrics[file][rule].lines.slice(0, 5).join(', ');
        failures.push(`${file} ${rule} budget ${budget} exceeds ${allowed} (lines ${lines})`);
      }
    }
  }
  if (failures.length) throw new Error('Complexity gate failed:\n' + failures.join('\n'));
  return next;
}

function baseBaseline(commit, cwd = root) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid quality base commit.');
  const file = '.github/quality/baseline.json';
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  // The PR that introduces the checks has no baseline on its target branch.
  if (!git('ls-tree', '--name-only', commit, '--', file).trim()) return null;
  return JSON.parse(git('show', commit + ':' + file));
}

async function main(args) {
  const update = args[0] === '--write-baseline';
  if (args.length > Number(update)) throw new Error('Usage: npm run quality [-- --write-baseline]');
  const { thresholds } = await import('./eslint.metrics.config.mjs');
  const files = qualityFiles();
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
    if (result.status !== 0) throw result.error || new Error('Syntax check failed for ' + file);
  }
  const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(__dirname, 'eslint.metrics.config.mjs') });
  const metrics = collectMetrics(await eslint.lintFiles(files), files, thresholds);
  const previous = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (process.env.QUALITY_BASE_SHA) {
    const base = baseBaseline(process.env.QUALITY_BASE_SHA);
    if (base) checkBaseline(metrics, base, thresholds);
  }
  const next = checkBaseline(metrics, previous, thresholds);
  if (!isDeepStrictEqual(previous, next)) {
    if (!update) throw new Error('Complexity decreased. Run npm run quality:update and include the reduced baseline.');
    fs.writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n');
    console.log('Updated the complexity baseline.');
  }
  console.log(`Quality checks passed for ${files.length} files.`);
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { baseBaseline, collectMetrics, checkBaseline };
