'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { install } = require('../lab/context-speed.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const payload = path.join(root, 'payload');
  const sidecar = path.join(payload, 'sidecars/monitor');
  fs.mkdirSync(sidecar, { recursive: true });
  fs.writeFileSync(path.join(payload, 'plugin.json'), '{"name":"agy-context-speed"}');
  fs.writeFileSync(path.join(sidecar, 'sidecar.json'), '{"command":"node","args":["main.mjs"],"env":{"KEEP":"yes"}}');
  fs.writeFileSync(path.join(sidecar, 'main.mjs'), 'original panel source');
  fs.copyFileSync(path.join(__dirname, '../lab/context-speed-bootstrap.mjs'), path.join(sidecar, 'lab-bootstrap.mjs'));
  const profile = path.join(root, 'profile');
  const configDir = path.join(profile, 'gemini/config');
  fs.mkdirSync(configDir, { recursive: true });
  const configFile = path.join(configDir, 'config.json');
  const plugin = path.join(configDir, 'plugins/agy-context-speed');
  const run = () => install({ getPath: name => { assert.equal(name, 'userData'); return profile; } }, { payload });
  return { root, payload, configDir, configFile, plugin, run };
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('first enhanced startup deploys the panel with the bundled runtime and preserves unrelated settings', t => {
  const f = fixture(t);
  fs.writeFileSync(f.configFile, JSON.stringify({ theme: 'dark', sidecars: { other: { enabled: false } } }));
  assert.equal(f.run(), true);
  assert.deepEqual(read(f.configFile), { theme: 'dark', sidecars: {
    other: { enabled: false }, 'agy-context-speed/monitor': { enabled: true },
  } });
  const sidecar = read(path.join(f.plugin, 'sidecars/monitor/sidecar.json'));
  assert.equal(sidecar.command, process.execPath);
  assert.deepEqual(sidecar.env, { KEEP: 'yes', ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(sidecar.args, ['lab-bootstrap.mjs']);
  assert.equal(fs.readFileSync(path.join(f.plugin, 'sidecars/monitor/main.mjs'), 'utf8'), 'original panel source');
});

test('upgrades and repeat launches retain edited plugin files and an explicitly disabled or removed entry', t => {
  const f = fixture(t);
  f.run();
  const edited = path.join(f.plugin, 'sidecars/monitor/main.mjs');
  fs.writeFileSync(edited, 'user version');
  fs.writeFileSync(f.configFile, '{"sidecars":{"agy-context-speed/monitor":{"enabled":false}}}');
  assert.equal(f.run(), false);
  assert.equal(read(f.configFile).sidecars['agy-context-speed/monitor'].enabled, false);
  fs.writeFileSync(f.configFile, '{}');
  assert.equal(f.run(), false);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), '{}');
  assert.equal(fs.readFileSync(edited, 'utf8'), 'user version');
});

test('an existing disabled entry is preserved byte for byte on first enhanced launch', t => {
  const f = fixture(t);
  const original = '\uFEFF{ "sidecars": { "agy-context-speed/monitor": { "enabled": false, "custom": 2 } } }\n';
  fs.writeFileSync(f.configFile, original);
  f.run();
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), original);
  assert.ok(fs.existsSync(path.join(f.plugin, 'plugin.json')));
});

test('an existing user plugin is enabled when unconfigured without overwriting any files', t => {
  const f = fixture(t);
  fs.mkdirSync(f.plugin, { recursive: true });
  fs.writeFileSync(path.join(f.plugin, 'plugin.json'), '{"name":"agy-context-speed","custom":true}');
  fs.writeFileSync(path.join(f.plugin, 'user-source.js'), 'user code');
  f.run();
  assert.equal(read(f.configFile).sidecars['agy-context-speed/monitor'].enabled, true);
  assert.equal(read(path.join(f.plugin, 'plugin.json')).custom, true);
  assert.equal(fs.readFileSync(path.join(f.plugin, 'user-source.js'), 'utf8'), 'user code');
  assert.equal(fs.existsSync(path.join(f.plugin, 'sidecars')), false);
});

test('invalid settings or a foreign plugin stop setup without changing user files', t => {
  const f = fixture(t);
  for (const value of ['broken', '[]', '{"sidecars":null}']) {
    fs.writeFileSync(f.configFile, value);
    assert.throws(f.run);
    assert.equal(fs.readFileSync(f.configFile, 'utf8'), value);
    assert.equal(fs.existsSync(f.plugin), false);
  }
  fs.writeFileSync(f.configFile, '{}');
  fs.mkdirSync(f.plugin, { recursive: true });
  fs.writeFileSync(path.join(f.plugin, 'plugin.json'), '{"name":"someone-else"}');
  assert.throws(f.run, /occupied/);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), '{}');
});

test('a failed atomic config replace leaves the original intact and can retry next launch', t => {
  const f = fixture(t);
  fs.writeFileSync(f.configFile, '{"keep":true}');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.configFile) throw new Error('config is locked');
    rename(from, to);
  });
  assert.throws(f.run, /locked/);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), '{"keep":true}');
  assert.equal(fs.readdirSync(f.configDir).some(name => name.endsWith('.tmp')), false);
  t.mock.restoreAll();
  assert.equal(f.run(), true);
  assert.equal(read(f.configFile).sidecars['agy-context-speed/monitor'].enabled, true);
});

test('linked configuration cannot redirect enhanced setup outside the Lab profile', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t);
  const external = path.join(f.root, 'external.json');
  fs.writeFileSync(external, '{}');
  fs.symlinkSync(external, f.configFile);
  assert.throws(f.run, /linked/);
  assert.equal(fs.readFileSync(external, 'utf8'), '{}');
});

test('the bundled runtime bootstrap registers the host SDK before importing the panel', async t => {
  const f = fixture(t);
  f.run();
  const monitor = path.join(f.plugin, 'sidecars/monitor');
  fs.copyFileSync(path.join(__dirname, '../lab/context-speed-bootstrap.mjs'), path.join(monitor, 'lab-bootstrap.mjs'));
  const sdk = path.join(f.configDir, 'lib/node_modules/sidecar_sdk');
  fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'register_loader.js'), 'import { register } from "node:module"; register("./loader.mjs", import.meta.url);');
  fs.writeFileSync(path.join(sdk, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(sdk, 'loader.mjs'), `export async function resolve(name, context, next) {
    return name === 'sidecar_sdk' ? { url: new URL('./index.mjs', import.meta.url).href, shortCircuit: true } : next(name, context);
  }`);
  fs.writeFileSync(path.join(sdk, 'index.mjs'), 'export const SidecarApp = "host SDK";');
  fs.writeFileSync(path.join(monitor, 'main.mjs'), 'import { SidecarApp } from "sidecar_sdk"; console.log(SidecarApp);');
  const { promisify } = require('node:util');
  const { stdout } = await promisify(require('node:child_process').execFile)(process.execPath, [path.join(monitor, 'lab-bootstrap.mjs')]);
  assert.equal(stdout.trim(), 'host SDK');
});

test('a settings edit during payload deployment is retained and initialization can retry', t => {
  const f = fixture(t);
  fs.writeFileSync(f.configFile, '{}');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === f.plugin) fs.writeFileSync(f.configFile, '{"sidecars":{"agy-context-speed/monitor":{"enabled":false}}}');
  });
  assert.throws(f.run, /changed during/);
  assert.equal(read(f.configFile).sidecars['agy-context-speed/monitor'].enabled, false);
  t.mock.restoreAll();
  assert.equal(f.run(), true);
  assert.equal(read(f.configFile).sidecars['agy-context-speed/monitor'].enabled, false);
});
