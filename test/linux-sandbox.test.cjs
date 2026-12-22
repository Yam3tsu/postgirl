const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isSetuidHelper, apiVersion, prepareSandbox } = require('../scripts/linux-sandbox.cjs');

test('sandbox helper must be a root-owned regular file with mode 4755', () => {
  const file = { isFile: () => true, uid: 0, gid: 0, mode: 0o104755 };
  assert.ok(isSetuidHelper(file));
  assert.ok(!isSetuidHelper(undefined));
  for (const changed of [{ uid: 1000 }, { gid: 1000 }, { mode: 0o100755 }, { mode: 0o104775 }, { isFile: () => false }]) {
    assert.ok(!isSetuidHelper({ ...file, ...changed }));
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postgirl-sandbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helper = (name, version) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\n[ "$1" = "--get-api" ] && echo ' + version + '\n', { mode: 0o755 });
    return file;
  };
  return { dir, helper, bundled: helper('chrome-sandbox', '1') };
}

test('Linux setup preserves the original if already configured or no trusted helper matches', { skip: process.platform !== 'linux' }, t => {
  const { dir, helper, bundled } = fixture(t);
  const missing = path.join(dir, 'missing');
  const incompatible = helper('other-version', '2');
  const invalid = helper('invalid', 'bad-api');
  const current = fs.statSync(bundled);
  assert.equal(apiVersion(missing), null);
  assert.equal(apiVersion(invalid), null);
  prepareSandbox(dir, { trusted: () => true, version: () => assert.fail('already configured') });
  prepareSandbox(dir, { candidates: [missing, incompatible, invalid], trusted: info => info && info.ino !== current.ino });
  prepareSandbox(dir, { candidates: [helper('untrusted', '1')] });
  assert.equal(fs.lstatSync(bundled).ino, current.ino);
  assert.ok(!fs.existsSync(bundled + '.electron'));
});

test('Linux setup links a compatible helper, preserves Electron’s file and can repair a stale link', { skip: process.platform !== 'linux' }, t => {
  const { dir, helper, bundled } = fixture(t);
  const original = fs.readFileSync(bundled);
  const compatible = helper('compatible', '1');
  const alternate = helper('alternate', '1');
  const trusted = new Set([compatible, alternate].map(file => fs.statSync(file).ino));
  const options = { candidates: [compatible, alternate], trusted: info => trusted.has(info?.ino) };
  prepareSandbox(dir, options);
  assert.equal(fs.readlinkSync(bundled), compatible);
  const link = fs.lstatSync(bundled).ino;
  prepareSandbox(dir, options);
  assert.equal(fs.lstatSync(bundled).ino, link);
  fs.unlinkSync(compatible);
  prepareSandbox(dir, options);
  assert.equal(fs.readlinkSync(bundled), alternate);
  assert.deepEqual(fs.readFileSync(bundled + '.electron'), original);
});
