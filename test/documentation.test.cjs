const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const manifest = require('../package.json');

const root = path.resolve(__dirname, '..');

test('local documentation links and npm commands resolve within the source checkout', () => {
  const documents = ['README.md', 'AGENTS.md', 'THIRD_PARTY_NOTICES.md',
    ...fs.readdirSync(path.join(root, 'docs')).filter(name => name.endsWith('.md')).map(name => 'docs/' + name)];
  for (const document of documents) {
    const file = path.join(root, document);
    const source = fs.readFileSync(file, 'utf8');
    for (const [, target] of source.matchAll(/\]\(([^)#\s]+)/g)) {
      if (/^(?:https?:|mailto:)/i.test(target)) continue;
      const local = path.resolve(path.dirname(file), decodeURIComponent(target));
      assert.ok(local.startsWith(root + path.sep) && fs.existsSync(local), document + ' links to ' + target);
    }
    for (const [, name] of source.matchAll(/\bnpm run ([\w:-]+)/g)) {
      assert.ok(Object.hasOwn(manifest.scripts, name), document + ' references npm run ' + name);
    }
  }
});

test('the direct dependency notices match the installed versions in the lockfile', () => {
  const lock = require('../package-lock.json');
  const rows = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8').split('\n');
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    const row = rows.find(line => line.includes('`' + name + '`'));
    assert.ok(row, 'Missing dependency in notices: ' + name);
    assert.equal(row.split('|').at(-2).trim(), lock.packages['node_modules/' + name].license, name);
  }
});
