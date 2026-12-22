const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withBackend } = require('./helpers.cjs');

const sourceRoot = path.join(__dirname, '..');
const retiredAssetHashes = new Set([
  '01a12a88a5a0c18b31ee445a8ec23e72e21d1d6381e3824706dca8d683556260',
  '1803fd47373bc362122047c4c7979762b93713c1afe5ac0709aa861405cabb32',
  '1bd3e2afc910a19012f353d4cc8b4e60b6b6b65c32ef59926ad6079f1ac65065',
  '209a68ef4c3b4773bee8089ef8855dba1617a1487e82523f400156c91a6580f5',
  '2f30f43dc5459023612a8c38713a8159f44c6d954604a24f525b8dc9ac32d28c',
  '35972800aa59acaa3a8227d07a8477fa6f46bc7ddea5d8d2eef691ede66be017',
  '3787e2f283651744e0b93d1fefb5936c7af26db8014c0def6651d050c56dd47e',
  '3b98b0dc3bed9d40f43e64adba5de47c76895338a96f0a5a314676cd6287eca9',
  '482994b911cc3e869aa8ace6d9932d67b68de83ea2885207ce165ff04c38d7bc',
  '483d6a3e3f9d439a61a4d9afb757e556948605aeb58245441325133c02c57fe6',
  '5167743a987c61be3e0901f86e66ea4ad4d160dad51955c77c7c010d7dcf2bfd',
  '536106847bdbdd947ffce4ba97020882f968d5de65a7b202a1f6f738897a2b7d',
  '76c3eb0c79f71dd50337b8cca2c3006ff0a5dd774fb18601ba8a9497574a4735',
  '77b8d327de844bfaab4618c424bbe957523752f31633058281e9204a47e0d414',
  '8458f8afa67b5691c1fcbe51607a2dafb53a9839e48131c608a186b65415d96d',
  '8b17778aa1b599ccbbd489890407889dd9e114a6473cf90c767bbd9831e670eb',
  'aec73479a132456261b0a19caf3f63890101deb30765b8e701f65cdb8dc92a12',
  'b0b34c92f50a9913028fe56a0b78306fd87acb4be9ce3ffd016a3623b2ea7d6d',
  'b193edbc151b287f5442f9fd699d9868ca4580274f0ca0faeca98392f824f3ef',
  'bab4e8083d05d9694dc183fd63806f140c733e7f07f483bd8d01e7b0429d7dc0',
  'c00a3e04fae20e48159f96e0621207a4152e2829ea737c5b56fde1fc4d3b7dc5',
  'd61b45b8b3cded238a65ee0aac4043b989f11cee56acfe5c889777f961f241a2',
  'dff9756992aff2a71cc37362195c3a5da4e9f0e1c73dc3e4272dfb86bedff138',
  'e0ee01b0142ec367b696da73c5f78df81d1347ee246c2b8fb0dd6851b06847ec',
  'e4beb92453e6f9226abb3ea2f0a4a22ae09a95dda2aa9ea41f43fad385f5ffea',
  'ecc424b3b9257c274f2967d0be8af5f675766593c7756aec78830f81002344fc'
]);
// Keep the redrawn folder outline distinct from the retired icon.
const retiredFolderPathHash = '63b4c95e93ebede108f8201b10fafa00891478a074608c4afe9dca0f3d803761';
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const normalizePath = (value) => value.replace(/[\s,]+/g, ' ').trim();

function svgPathsIn(text) {
  const paths = [];
  for (const match of text.matchAll(/\bd\s*=\s*["']([^"']+)["']/g)) paths.push(match[1]);
  for (const match of text.matchAll(/setAttribute\(\s*['"]d['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g)) paths.push(match[1]);
  return paths;
}

function sourceFiles(root, prefix = '') {
  const result = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) result.push(...sourceFiles(root, relative));
    else if (/\.(?:cjs|js|html)$/.test(entry.name)) result.push(relative);
  }
  return result;
}

test('the client uses local assets and has no hard-coded external service endpoints', async t => {
  const allowed = new Set(['127.0.0.1', 'localhost', 'mock.local', 'placeholder.invalid', 'www.w3.org', 'api.example.com']);
  for (const file of ['main.cjs', 'preload.cjs', ...sourceFiles(sourceRoot, 'backend'), ...sourceFiles(sourceRoot, 'renderer')]) {
    const source = fs.readFileSync(path.join(sourceRoot, file), 'utf8');
    for (const match of source.matchAll(/\b(?:https?|wss?|mqtts?):\/\/([a-z0-9][a-z0-9.-]*)/gi)) {
      assert.ok(allowed.has(match[1]), `Unexpected service host in ${file}: ${match[1]}`);
    }
  }

  const rendererRoot = path.join(sourceRoot, 'renderer');
  const rendererFiles = fs.readdirSync(rendererRoot);
  const media = rendererFiles.filter((name) => /\.(?:png|jpe?g|gif|svg|ico|webp|woff2?|ttf|otf|eot)$/i.test(name));
  assert.deepEqual(media, ['postgirl.png'], 'renderer must ship only the custom Postgirl logo');
  const logo = fs.readFileSync(path.join(rendererRoot, 'postgirl.png'));
  assert.ok(!retiredAssetHashes.has(sha256(logo)), 'logo must not be a third-party asset');
  assert.equal(logo.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'logo must be a valid PNG image');

  for (const name of rendererFiles.filter((file) => /\.(?:html|css|js)$/i.test(file))) {
    const source = fs.readFileSync(path.join(rendererRoot, name), 'utf8');
    for (const value of svgPathsIn(source)) {
      const normalized = normalizePath(value);
      assert.notEqual(sha256(normalized), retiredFolderPathHash, `${name} must not reuse the retired folder icon`);
    }
    if (/\.(?:html|css)$/i.test(name)) {
      assert.ok(!/@font-face\b/i.test(source), `${name} must not bundle external font faces`);
      assert.ok(!/url\(\s*['"]?(?:https?:)?\/\//i.test(source), `${name} must not load remote graphic assets`);
    }
  }
  const { backend } = await withBackend(t, 'postgirl-autonomy-');
  assert.equal(new URL(backend.origin).hostname, '127.0.0.1');
});
