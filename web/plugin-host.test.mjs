import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PLUGIN_ROOT, PROFILE_ROOT } from './browser-store.js';
import { unpackPlugin, PluginRegistry, Broker, PluginError, METHOD_CAPABILITY, CAPABILITIES, validatePreferenceValue } from './plugin-host.js';
import { PluginRuntime, MAX_RESTARTS } from './plugin-runtime.js';

class MemStore {
  constructor() { this.files = new Map(); }
  async readJson(p, fb) { const b = this.files.get(p); return b ? JSON.parse(new TextDecoder().decode(b)) : fb; }
  async writeJson(p, v) { this.files.set(p, new TextEncoder().encode(JSON.stringify(v))); }
  async readText(p) { const b = this.files.get(p); if (!b) throw new DOMException('x', 'NotFoundError'); return new TextDecoder().decode(b); }
  async writeBytes(p, b) { this.files.set(p, b); }
  async remove(p, rec) { let hit = this.files.delete(p); if (rec) for (const k of [...this.files.keys()]) if (k.startsWith(p + '/')) { this.files.delete(k); hit = true; } if (!hit) throw new DOMException('x', 'NotFoundError'); }
  async list(p) {
    const seen = new Map();
    for (const k of this.files.keys()) if (k.startsWith(p + '/')) { const rest = k.slice(p.length + 1); const [head, ...tail] = rest.split('/'); seen.set(head, tail.length ? 'directory' : 'file'); }
    if (!seen.size) throw new DOMException('x', 'NotFoundError');
    return [...seen].map(([name, kind]) => ({ name, kind }));
  }
}
const fixture = async name => new Uint8Array(await readFile(new URL(`./testdata/${name}`, import.meta.url)));
const refuses = (fixtureName, label, code) => test(`unpack refuses ${label}`, async () => assert.throws(() => unpackPlugin(awaitSync(fixtureName)), e => e instanceof PluginError && e.code === code));
const cache = new Map();
for (const f of ['plugin-good', 'plugin-nested', 'plugin-symlink', 'plugin-dotdot', 'plugin-absolute', 'plugin-setuid', 'plugin-bomb', 'plugin-badcap', 'plugin-noentry', 'plugin-ts'])
  cache.set(f, await fixture(`${f}.tar.zst`));
const awaitSync = n => cache.get(n);

test('a good archive unpacks and its manifest validates', () => {
  const { manifest, files } = unpackPlugin(awaitSync('plugin-good'));
  assert.equal(manifest.id, 'hello-plugin'); assert.ok(files.has('main.js'));
});
test('an archive with a single top-level directory is unwrapped', () => {
  const { files } = unpackPlugin(awaitSync('plugin-nested')); assert.ok(files.has('plugin.json') && files.has('main.js'));
});
refuses('plugin-symlink', 'symlinks', 'link'); refuses('plugin-dotdot', '..', 'bad-path'); refuses('plugin-absolute', 'absolute paths', 'bad-path'); refuses('plugin-setuid', 'setuid bits', 'setuid');
refuses('plugin-bomb', 'a decompression bomb', 'too-large'); refuses('plugin-badcap', 'unknown capabilities', 'bad-manifest'); refuses('plugin-noentry', 'a missing entry file', 'bad-manifest');
test('plain tar and garbage are not zstd', () => assert.throws(() => unpackPlugin(new Uint8Array(1024)), e => e.code === 'not-zstd'));

const setup = async () => {
  const store = new MemStore(); const registry = new PluginRegistry(store);
  await store.writeJson(`${PROFILE_ROOT}/default/flags.json`, {}); await store.writeJson(`${PROFILE_ROOT}/work/flags.json`, {});
  return { store, registry };
};

test('install, per-profile enablement and default-deny grants', async () => {
  const { store, registry } = await setup();
  const result = await registry.install(awaitSync('plugin-good'));
  assert.equal(result.updated, false);
  assert.deepEqual((await registry.list()).map(p => [p.id, p.valid, p.runnable]), [['hello-plugin', true, true]]);
  const manifest = (await registry.list())[0].manifest;
  assert.deepEqual(await registry.effectiveCapabilities('default', manifest), [], 'default deny');
  assert.deepEqual(await registry.setGrants('default', manifest, ['log', 'url.open', 'flags.read']), ['log', 'flags.read'], 'only requested capabilities can be granted');
  assert.deepEqual(await registry.effectiveCapabilities('default', manifest), ['log', 'flags.read']);
  assert.deepEqual(await registry.effectiveCapabilities('work', manifest), [], 'grants are per profile');
  await registry.setEnabled('default', 'hello-plugin', false);
  assert.equal(await registry.isEnabled('default', 'hello-plugin'), false); assert.equal(await registry.isEnabled('work', 'hello-plugin'), true);
});

test('an update drops grants for capabilities the new manifest no longer asks for', async () => {
  const { store, registry } = await setup();
  await registry.install(awaitSync('plugin-good'));
  const manifest = (await registry.list())[0].manifest;
  await registry.setGrants('default', manifest, ['log', 'flags.read', 'settings.read']);
  const shrunk = { ...manifest, capabilities: ['log'] };
  store.files.set(`${PLUGIN_ROOT}/hello-plugin/plugin.json`, new TextEncoder().encode(JSON.stringify(shrunk)));
  const again = await registry.install(awaitSync('plugin-good')); // reinstalling restores the 3-cap manifest
  assert.equal(again.updated, true);
  await registry.setGrants('default', manifest, ['log', 'flags.read', 'settings.read']);
  const g = await registry.grants('default'); g['hello-plugin'].push('notify.send'); await registry.saveGrants('default', g);
  await registry.install(awaitSync('plugin-good'));
  assert.ok(!(await registry.grants('default'))['hello-plugin'].includes('notify.send'));
});

test('remove deletes files, grants, enablement and per-profile data', async () => {
  const { store, registry } = await setup();
  await registry.install(awaitSync('plugin-good'));
  const manifest = (await registry.list())[0].manifest;
  await registry.setGrants('default', manifest, ['log']); await registry.setEnabled('default', 'hello-plugin', false);
  await registry.savePreference('default', manifest, 'level', 7);
  await registry.remove('hello-plugin');
  assert.deepEqual(await registry.list(), []);
  assert.deepEqual(await registry.grants('default'), {});
  assert.ok(![...store.files.keys()].some(k => k.includes('hello-plugin')));
});

test('preferences validate against the manifest and fall back to defaults', async () => {
  const { registry } = await setup(); await registry.install(awaitSync('plugin-good'));
  const m = (await registry.list())[0].manifest;
  assert.deepEqual(await registry.preferences('default', m), { loud: false, level: 3, mode: 'a' });
  await registry.savePreference('default', m, 'level', 9); await registry.savePreference('default', m, 'mode', 'b');
  assert.deepEqual(await registry.preferences('default', m), { loud: false, level: 9, mode: 'b' });
  await assert.rejects(() => registry.savePreference('default', m, 'level', 11), PluginError);
  await assert.rejects(() => registry.savePreference('default', m, 'mode', 'c'), PluginError);
  await assert.rejects(() => registry.savePreference('default', m, 'nope', 1), PluginError);
  assert.equal(validatePreferenceValue({ type: 'int', minimum: 1, maximum: 2 }, 1.5), false);
});

test('a TypeScript-only plugin installs but is flagged as not runnable in the browser', async () => {
  const { registry } = await setup(); await registry.install(await fixture('plugin-ts.tar.zst'));
  assert.equal((await registry.list())[0].runnable, false);
});

const plugin = (caps) => ({ id: 'p', capabilities: new Set(caps) });
const env = (extra = {}) => ({ flags: async () => [{ key: 'FFlagA', value: 'true', source: 'user' }], setFlags: async () => {}, log: async () => {}, notify: async () => {},
  openUrl: async () => {}, state: async () => ({ place: 1 }), settings: { get: async () => ({}), set: async () => {} }, preferences: async () => ({}), ...extra });

test('broker: every method maps to a known capability and unknown methods are errors, not denials', async () => {
  for (const cap of Object.values(METHOD_CAPABILITY)) assert.ok(CAPABILITIES.includes(cap), cap);
  const broker = new Broker(env());
  assert.deepEqual(await broker.handle(plugin(['log']), { id: 1, method: 'rm.rf' }), { id: 1, status: 'error', message: 'unknown method rm.rf' });
});
test('broker: a call without the capability is denied and never reaches the host', async () => {
  let reached = false; const broker = new Broker(env({ flags: async () => { reached = true; return []; } }));
  assert.deepEqual(await broker.handle(plugin(['log']), { id: 2, method: 'flags.list' }), { id: 2, status: 'denied', capability: 'flags.read' });
  assert.equal(reached, false);
  assert.equal((await new Broker(env()).handle(plugin(['flags.read']), { id: 3, method: 'flags.get', params: { key: 'FFlagA' } })).result.value, 'true');
});
test('broker: validates arguments (flag names, https-only urls, notify summary) and refuses native-only features', async () => {
  const opened = []; const broker = new Broker(env({ openUrl: async (_, u) => opened.push(u) }));
  const all = plugin(CAPABILITIES);
  assert.equal((await broker.handle(all, { id: 1, method: 'flags.set', params: { values: { 'bad key': 1 } } })).status, 'error');
  assert.equal((await broker.handle(all, { id: 2, method: 'flags.set', params: { values: { FFlagGood: true } } })).status, 'ok');
  assert.equal((await broker.handle(all, { id: 3, method: 'url.open', params: { url: 'javascript:alert(1)' } })).status, 'error');
  assert.equal((await broker.handle(all, { id: 4, method: 'url.open', params: { url: 'http://example.com' } })).status, 'error');
  assert.equal((await broker.handle(all, { id: 5, method: 'url.open', params: { url: 'https://example.com/a' } })).status, 'ok');
  assert.deepEqual(opened, ['https://example.com/a']);
  assert.equal((await broker.handle(all, { id: 6, method: 'notify.send', params: {} })).status, 'error');
  for (const m of ['flags.setDynamic', 'presence.set', 'assets.override']) assert.match((await broker.handle(all, { id: 7, method: m, params: {} })).message, /not available|need/);
});
test('broker: rate limits a flooding plugin', async () => {
  const broker = new Broker(env(), { callsPerSecond: 5 }); const p = plugin(['log']); let limited = 0;
  for (let i = 0; i < 20; i += 1) if ((await broker.handle(p, { id: i, method: 'log.write', params: { message: 'x' } })).message === 'rate limited') limited += 1;
  assert.equal(limited, 15);
});
test('broker: plugin events are namespaced, must be declared, and only reach subscribers', async () => {
  const broker = new Broker(env()); const sent = []; broker.push = (id, line) => sent.push([id, line]);
  const a = { id: 'a', capabilities: new Set(['events.declare', 'events.publish']) }, b = { id: 'b', capabilities: new Set(['events.subscribe']) };
  assert.equal((await broker.handle(a, { id: 1, method: 'events.publish', params: { name: 'tick' } })).status, 'error');
  assert.equal((await broker.handle(a, { id: 2, method: 'events.declare', params: { name: 'tick' } })).result.type, 'a.tick');
  await broker.handle(b, { id: 3, method: 'events.subscribe', params: { type: 'a.tick' } });
  await broker.handle(a, { id: 4, method: 'events.publish', params: { name: 'tick', data: 1 } });
  assert.deepEqual(sent, [['b', { event: 'plugin.event', payload: { type: 'a.tick', data: 1 } }]]);
});

// ---- runtime supervision with a fake worker --------------------------------
class FakeWorker { constructor() { this.sent = []; this.terminated = false; FakeWorker.all.push(this); } postMessage(m) { this.sent.push(m); } terminate() { this.terminated = true; } }
FakeWorker.all = [];
const runtimeSetup = async (t = { now: 0, timers: [] }) => {
  const { store, registry } = await setup(); await registry.install(awaitSync('plugin-good'));
  store.files.set(`${PLUGIN_ROOT}/hello-plugin/main.js`, new TextEncoder().encode('// plugin'));
  const manifest = (await registry.list())[0].manifest; await registry.setGrants('default', manifest, ['log']);
  FakeWorker.all = [];
  const broker = new Broker(env());
  const runtime = new PluginRuntime({ registry, broker, store, createWorker: () => new FakeWorker(), now: () => t.now, setTimer: (fn, ms) => { const h = { fn, at: t.now + ms }; t.timers.push(h); return h; }, clearTimer: h => { if (h) h.cancelled = true; } });
  const tick = async (ms) => { t.now += ms; for (const h of [...t.timers]) if (!h.cancelled && h.at <= t.now) { h.cancelled = true; await h.fn(); } };
  return { runtime, registry, FakeWorker, t, tick, manifest };
};
test('runtime: starts only enabled, valid, runnable plugins; init carries the entry source', async () => {
  const { runtime } = await runtimeSetup(); await runtime.startProfile('default');
  assert.equal(runtime.status('hello-plugin'), 'running'); assert.deepEqual(FakeWorker.all[0].sent[0], { type: 'init', id: 'hello-plugin', source: '// plugin' });
});
test('runtime: rpc from the worker is brokered and answered as a JSON line', async () => {
  const { runtime } = await runtimeSetup(); await runtime.startProfile('default');
  const w = FakeWorker.all[0]; await w.onmessage({ data: { type: 'rpc', request: { id: 5, method: 'log.write', params: { message: 'hi' } } } });
  await w.onmessage({ data: { type: 'rpc', request: { id: 6, method: 'flags.list' } } });
  assert.deepEqual(w.sent.slice(1).map(m => JSON.parse(m.line)), [{ id: 5, status: 'ok', result: null }, { id: 6, status: 'denied', capability: 'flags.read' }]);
});
test('runtime: revoking a grant restarts exactly that plugin with the new capability set', async () => {
  const { runtime, registry, manifest } = await runtimeSetup(); await runtime.startProfile('default');
  const first = FakeWorker.all[0]; await registry.setGrants('default', manifest, ['log', 'flags.read']); await runtime.reconcile();
  assert.equal(first.terminated, true); assert.equal(FakeWorker.all.length, 2);
  await registry.setEnabled('default', 'hello-plugin', false); await runtime.reconcile();
  assert.equal(FakeWorker.all[1].terminated, true); assert.equal(runtime.status('hello-plugin'), 'stopped');
});
test('runtime: a crashing plugin is restarted with backoff, then left crashed after the limit', async () => {
  const { runtime, tick } = await runtimeSetup(); await runtime.startProfile('default');
  for (let i = 0; i <= MAX_RESTARTS; i += 1) {
    const w = FakeWorker.all.at(-1); w.onerror({ message: 'boom' });
    if (i < MAX_RESTARTS) { assert.equal(runtime.status('hello-plugin'), 'restarting'); await tick(10_000); assert.equal(runtime.status('hello-plugin'), 'running'); }
  }
  assert.equal(runtime.status('hello-plugin'), 'crashed'); assert.equal(runtime.statusDetail('hello-plugin').error, 'boom');
});
test('runtime: a worker that stops sending heartbeats is killed as unresponsive', async () => {
  const { runtime, tick } = await runtimeSetup(); await runtime.startProfile('default');
  const w = FakeWorker.all[0]; await tick(2000); await w.onmessage({ data: { type: 'ping' } }); await tick(4000); assert.equal(w.terminated, false);
  await tick(3000); assert.equal(w.terminated, true); assert.match(runtime.statusDetail('hello-plugin').error, /unresponsive/);
});
test('runtime: stopAll tears every sandbox down', async () => {
  const { runtime } = await runtimeSetup(); await runtime.startProfile('default'); runtime.stopAll();
  assert.ok(FakeWorker.all.every(w => w.terminated)); assert.equal(runtime.running.size, 0);
});

// ---- built-in plugins, folder installs, restore defaults ----------------------
import { pluginFromFolder } from './plugin-host.js';
import { readFile as readDisk } from 'node:fs/promises';
const diskFetch = async (url) => { try { const body = await readDisk(new URL(url)); return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body.toString() }; } catch { return { ok: false, status: 404 }; } };
const builtinRegistry = async () => { const store = new MemStore(); await store.writeJson(`${PROFILE_ROOT}/default/flags.json`, {}); return { store, registry: new PluginRegistry(store, { builtinBase: new URL('./builtin-plugins/', import.meta.url).href, fetchImpl: diskFetch }) }; };

test('built-in plugins are listed, runnable, default-deny, and cannot be removed', async () => {
  const { registry } = await builtinRegistry();
  const list = await registry.list();
  assert.deepEqual(list.map(p => [p.id, !!p.builtin, p.runnable]), [['flag-inspector', true, true], ['fps-flex', true, true], ['hide-gui', true, true]]);
  const flag = list.find(p => p.id === 'flag-inspector');
  assert.deepEqual(await registry.effectiveCapabilities('default', flag.manifest), []);
  assert.equal(await registry.isEnabled('default', 'fps-flex'), false, 'fps-flex stays off by default, as in the native client');
  assert.match(await registry.readEntrySource(flag), /Deno\.stdin/);
  assert.ok(!/^\s*(import|export)\s/m.test(await registry.readEntrySource(flag)), 'plain script body');
  await assert.rejects(() => registry.remove('hide-gui'), e => e.code === 'builtin');
});
test('an installed plugin with the same id as a built-in takes precedence', async () => {
  const { registry } = await builtinRegistry();
  const archive = await fixture('plugin-good.tar.zst'); await registry.install(archive);
  const ids = (await registry.list()).map(p => [p.id, !!p.builtin]); assert.deepEqual(ids.find(x => x[0] === 'hello-plugin'), ['hello-plugin', false]);
});
test('pluginFromFolder validates like an archive: unwraps one top directory, refuses traversal and missing manifests', async () => {
  const enc = new TextEncoder(); const manifest = JSON.stringify({ id: 'dev-plugin', name: 'Dev', entry: 'main.js', capabilities: ['log'] });
  const ok = pluginFromFolder([['dev-plugin/plugin.json', enc.encode(manifest)], ['dev-plugin/main.js', enc.encode('//')]]);
  assert.equal(ok.manifest.id, 'dev-plugin'); assert.ok(ok.files.has('main.js'));
  assert.throws(() => pluginFromFolder([['plugin.json', enc.encode(manifest)], ['main.js', enc.encode('//')], ['../x', enc.encode('x')]]), e => e.code === 'bad-path');
  assert.throws(() => pluginFromFolder([['main.js', enc.encode('//')]]), e => e.code === 'bad-manifest');
  assert.throws(() => pluginFromFolder([['plugin.json', enc.encode(manifest)]]), e => e.code === 'bad-manifest', 'entry must exist');
  const { registry } = await builtinRegistry(); await registry.installFiles(ok);
  assert.equal((await registry.list()).find(p => p.id === 'dev-plugin').valid, true);
});
test('Restore defaults forgets saved preference answers for that profile only', async () => {
  const { registry } = await builtinRegistry(); await registry.install(awaitSync('plugin-good'));
  const m = (await registry.list()).find(p => p.id === 'hello-plugin').manifest;
  await registry.savePreference('default', m, 'level', 9); await registry.savePreference('work', m, 'level', 8);
  await registry.resetPreferences('default', m); await registry.resetPreferences('default', m);
  assert.equal((await registry.preferences('default', m)).level, 3); assert.equal((await registry.preferences('work', m)).level, 8);
});

test('runtime: a plugin that exits cleanly stays finished across reconciles, and runs again when its permissions change', async () => {
  const { runtime, registry, manifest } = await runtimeSetup(); await runtime.startProfile('default');
  await FakeWorker.all[0].onmessage({ data: { type: 'exit', code: 0 } });
  assert.equal(runtime.status('hello-plugin'), 'finished'); await runtime.reconcile(); await runtime.reconcile();
  assert.equal(FakeWorker.all.length, 1, 'not relaunched');
  await registry.setGrants('default', manifest, ['log', 'flags.read']); await runtime.reconcile();
  assert.equal(FakeWorker.all.length, 2, 'new permissions run it again');
  runtime.stop('hello-plugin'); await registry.setEnabled('default', 'hello-plugin', false); await runtime.reconcile();
  await registry.setEnabled('default', 'hello-plugin', true); await runtime.reconcile(); assert.equal(FakeWorker.all.length, 3, 're-enabling runs it again');
});
