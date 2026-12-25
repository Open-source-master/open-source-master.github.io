// Cordial plugins in the browser (ADR-008 / ADR-013 / ADR-014 / ADR-020).
//
// This module is the main-thread half of the plugin host:
//   * unpack a `.tar.zst` assuming the archive is hostile (same refusals as the
//     native unpacker: no links, no devices, no setuid, no `..`, capped sizes),
//   * validate `plugin.json` (id, version, entry, capabilities, preferences),
//   * keep per-profile enablement, grants (default deny) and preference answers
//     in the same files the native shell uses,
//   * broker every call a sandboxed plugin makes: closed method->capability
//     table, `denied` vs `error` distinguished, rate limited.
// The sandbox itself lives in plugin-sandbox-worker.js.

import { Decompress } from './vendor/fzstd.mjs';
import { PLUGIN_ROOT, PROFILE_ROOT, validProfileName } from './browser-store.js';

export const CAPABILITIES = [
  'flags.read', 'flags.write', 'flags.write.dynamic', 'log', 'lifecycle.read', 'state.read', 'presence.set',
  'notify.send', 'url.open', 'assets.override', 'settings.read', 'settings.write', 'events.declare', 'events.publish', 'events.subscribe',
];
export const CAPABILITY_DESCRIPTIONS = {
  'flags.read': 'Read the FastFlags in effect and where each came from.',
  'flags.write': 'Contribute startup FastFlags (applied at the next launch).',
  'flags.write.dynamic': 'Change dynamic FastFlags while the game runs.',
  'log': 'Write lines to Cordial\'s log.',
  'lifecycle.read': 'Be told when the client launches, is ready and shuts down.',
  'state.read': 'See which place and server you are in and who is playing.',
  'presence.set': 'Publish Discord Rich Presence.',
  'notify.send': 'Show desktop notifications.',
  'url.open': 'Open web addresses (https only).',
  'assets.override': 'Replace game assets.',
  'settings.read': 'Read its own saved settings and preferences.',
  'settings.write': 'Save its own settings.',
  'events.declare': 'Declare events other plugins can subscribe to.',
  'events.publish': 'Publish events it declared.',
  'events.subscribe': 'Subscribe to other plugins\' events.',
};
/** Closed table, as in cordial-plugins/src/protocol.rs: an unknown method is unknown, never a capability guess. */
export const METHOD_CAPABILITY = {
  'flags.list': 'flags.read', 'flags.get': 'flags.read', 'flags.set': 'flags.write', 'flags.setDynamic': 'flags.write.dynamic',
  'log.write': 'log', 'lifecycle.subscribe': 'lifecycle.read', 'state.get': 'state.read',
  'presence.set': 'presence.set', 'presence.clear': 'presence.set', 'notify.send': 'notify.send', 'url.open': 'url.open',
  'assets.override': 'assets.override', 'settings.get': 'settings.read', 'preferences.get': 'settings.read', 'settings.set': 'settings.write',
  'events.declare': 'events.declare', 'events.publish': 'events.publish', 'events.subscribe': 'events.subscribe',
};

export const LIMITS = { maxEntries: 4096, maxTotalBytes: 64 * 1024 * 1024, maxArchiveBytes: 32 * 1024 * 1024, maxFileBytes: 16 * 1024 * 1024 };
export class PluginError extends Error { constructor(code, message) { super(message); this.name = 'PluginError'; this.code = code; } }

// ------------------------------------------------------------------ unpack ---
const decoder = new TextDecoder();
const field = (block, start, length) => { let end = start; while (end < start + length && block[end] !== 0) end += 1; return decoder.decode(block.subarray(start, end)); };
const octal = (block, start, length) => { const text = field(block, start, length).trim(); return text ? parseInt(text, 8) : 0; };

export function zstdDecompress(bytes, limit = LIMITS.maxTotalBytes + 4 * 1024 * 1024) {
  if (bytes.length < 4 || bytes[0] !== 0x28 || bytes[1] !== 0xb5 || bytes[2] !== 0x2f || bytes[3] !== 0xfd) throw new PluginError('not-zstd', 'Not a zstd-compressed (.tar.zst) archive.');
  if (bytes.length > LIMITS.maxArchiveBytes) throw new PluginError('too-large', 'The plugin archive is too large.');
  const chunks = []; let total = 0;
  const stream = new Decompress((chunk) => {
    total += chunk.length;
    if (total > limit) throw new PluginError('too-large', 'The archive expands beyond the size limit.');
    chunks.push(chunk);
  });
  try { stream.push(bytes, true); } catch (error) { if (error instanceof PluginError) throw error; throw new PluginError('corrupt', 'The zstd stream is corrupt.'); }
  const out = new Uint8Array(total); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function checkPath(path) {
  const clean = path.replace(/\/+$/, '');
  if (!clean || clean.startsWith('/') || clean.includes('\\') || clean.includes('\0') || clean.split('/').some(p => p === '..' || p === '' )) {
    throw new PluginError('bad-path', `Refusing unsafe path in archive: ${JSON.stringify(path)}`);
  }
  return clean.replace(/^(\.\/)+/, '');
}

/** Parse a tar (ustar/pax/GNU long names). Returns Map<path, Uint8Array>; directories are implicit. */
export function untar(bytes, limits = LIMITS) {
  const files = new Map(); let offset = 0, count = 0, total = 0, longName = null, pax = {};
  while (offset + 512 <= bytes.length) {
    const block = bytes.subarray(offset, offset + 512);
    if (block.every(b => b === 0)) break;
    let sum = 0; for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : block[i];
    if (sum !== octal(block, 148, 8)) throw new PluginError('corrupt', 'Tar header checksum mismatch.');
    const type = String.fromCharCode(block[156] || 48);
    let size = octal(block, 124, 12);
    const prefix = field(block, 345, 155); let name = field(block, 0, 100);
    if (field(block, 257, 6).startsWith('ustar') && prefix) name = `${prefix}/${name}`;
    const mode = octal(block, 100, 8);
    offset += 512;
    if (pax.size != null) size = Number(pax.size);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.length) throw new PluginError('corrupt', 'Tar entry runs past the end of the archive.');
    const data = bytes.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === 'x') { pax = {}; for (const line of decoder.decode(data).split('\n')) { const m = /^\d+ ([^=]+)=(.*)$/.exec(line); if (m) pax[m[1]] = m[2]; } continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = decoder.decode(data).replace(/\0.*$/s, ''); continue; }
    if (pax.path) name = pax.path; if (longName) name = longName;
    pax = {}; longName = null;
    count += 1; if (count > limits.maxEntries) throw new PluginError('too-many', `The archive has more than ${limits.maxEntries} entries.`);
    if (type === '1' || type === '2') throw new PluginError('link', `Refusing a link in the archive: ${name}`);
    if (type !== '0' && type !== '5') throw new PluginError('special', `Refusing a special file in the archive: ${name}`);
    if (mode & 0o6000) throw new PluginError('setuid', `Refusing setuid/setgid bits on ${name}`);
    const path = checkPath(name);
    if (type === '5') continue;
    if (size > limits.maxFileBytes) throw new PluginError('too-large', `${path} is too large.`);
    total += size; if (total > limits.maxTotalBytes) throw new PluginError('too-large', 'The archive expands beyond the size limit.');
    files.set(path, data.slice());
  }
  return files;
}

// ---------------------------------------------------------------- manifest ---
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const KEY_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
export const MAX_PREFERENCES = 64, MAX_TEXT_BYTES = 4096;

export function validateManifest(manifest, files) {
  const fail = (m) => { throw new PluginError('bad-manifest', m); };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('plugin.json must be an object.');
  if (typeof manifest.id !== 'string' || !ID_PATTERN.test(manifest.id)) fail('plugin.json: "id" must be 1-64 characters of a-z, 0-9, "-" or "_".');
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 80 || CONTROL.test(manifest.name)) fail('plugin.json: "name" is missing or invalid.');
  if (manifest.version != null && (typeof manifest.version !== 'string' || !SEMVER.test(manifest.version))) fail('plugin.json: "version" must be major.minor.patch.');
  if (typeof manifest.entry !== 'string') fail('plugin.json: "entry" is required.');
  checkPath(manifest.entry);
  if (files && !files.has(manifest.entry)) fail(`plugin.json: entry "${manifest.entry}" is not in the archive.`);
  if (!Array.isArray(manifest.capabilities ?? [])) fail('plugin.json: "capabilities" must be an array.');
  for (const cap of manifest.capabilities ?? []) if (!CAPABILITIES.includes(cap)) fail(`plugin.json: unknown capability "${cap}".`);
  if (new Set(manifest.capabilities ?? []).size !== (manifest.capabilities ?? []).length) fail('plugin.json: duplicate capability.');
  const prefs = manifest.preferences ?? [];
  if (!Array.isArray(prefs)) fail('plugin.json: "preferences" must be an array.');
  if (prefs.length > MAX_PREFERENCES) fail(`plugin.json: at most ${MAX_PREFERENCES} preferences.`);
  const keys = new Set();
  for (const p of prefs) {
    if (!p || typeof p.key !== 'string' || !KEY_PATTERN.test(p.key) || keys.has(p.key)) fail('plugin.json: preference keys must be unique lowercase identifiers.');
    keys.add(p.key);
    for (const text of [p.title, p.description, p.group]) if (text != null && (typeof text !== 'string' || CONTROL.test(text) || text.length > 200)) fail(`plugin.json: preference "${p.key}" has an invalid title/description/group.`);
    if (typeof p.title !== 'string' || !p.title) fail(`plugin.json: preference "${p.key}" needs a title.`);
    if (p.type === 'bool') { if (p.default != null && typeof p.default !== 'boolean') fail(`preference "${p.key}": default must be a boolean.`); }
    else if (p.type === 'int') {
      if (p.default != null && !Number.isInteger(p.default)) fail(`preference "${p.key}": default must be an integer.`);
      for (const k of ['minimum', 'maximum', 'step']) if (p[k] != null && !Number.isInteger(p[k])) fail(`preference "${p.key}": ${k} must be an integer.`);
      if (p.minimum != null && p.maximum != null && p.minimum > p.maximum) fail(`preference "${p.key}": minimum exceeds maximum.`);
    } else if (p.type === 'choice') {
      if (!Array.isArray(p.options) || !p.options.length || p.options.some(o => typeof o?.value !== 'string' || typeof o?.label !== 'string')) fail(`preference "${p.key}": choice needs options with value and label.`);
      if (typeof p.default !== 'string' || !p.options.some(o => o.value === p.default)) fail(`preference "${p.key}": default must be one of the options.`);
    } else if (p.type === 'text') {
      if (p.default != null && (typeof p.default !== 'string' || new TextEncoder().encode(p.default).length > MAX_TEXT_BYTES)) fail(`preference "${p.key}": default text is too long.`);
    } else fail(`preference "${p.key}": type must be bool, int, choice or text.`);
  }
  return manifest;
}
export function preferenceDefault(p) { return p.type === 'bool' ? (p.default ?? false) : p.type === 'int' ? (p.default ?? 0) : p.type === 'text' ? (p.default ?? '') : p.default; }
export function validatePreferenceValue(p, value) {
  if (p.type === 'bool') return typeof value === 'boolean';
  if (p.type === 'int') return Number.isInteger(value) && (p.minimum == null || value >= p.minimum) && (p.maximum == null || value <= p.maximum);
  if (p.type === 'choice') return p.options.some(o => o.value === value);
  return typeof value === 'string' && new TextEncoder().encode(value).length <= MAX_TEXT_BYTES;
}

/** Unpack and validate an archive. Returns { manifest, files } with the plugin's files rooted at plugin.json. */
export function unpackPlugin(archiveBytes) {
  let files = untar(zstdDecompress(archiveBytes));
  if (!files.has('plugin.json')) {
    const tops = new Set([...files.keys()].map(p => p.split('/')[0]));
    if (tops.size === 1 && files.has(`${[...tops][0]}/plugin.json`)) {
      const top = `${[...tops][0]}/`;
      files = new Map([...files].filter(([p]) => p.startsWith(top)).map(([p, d]) => [p.slice(top.length), d]));
    }
  }
  const raw = files.get('plugin.json');
  if (!raw) throw new PluginError('bad-manifest', 'The archive has no plugin.json.');
  let manifest; try { manifest = JSON.parse(decoder.decode(raw)); } catch { throw new PluginError('bad-manifest', 'plugin.json is not valid JSON.'); }
  validateManifest(manifest, files);
  return { manifest, files };
}

/** Whether the browser can run this entry (JavaScript only; TypeScript needs a build step). */
export function entryRunnable(manifest) { return /\.(m?js)$/i.test(manifest.entry); }

// ---------------------------------------------------------------- registry ---
export const pluginDefaultEnabled = id => id !== 'fps-flex';

export class PluginRegistry {
  /** `builtins`: { base, fetchImpl } -- plugins shipped with Cordial Web (web/builtin-plugins). */
  constructor(store, { builtinBase = new URL('./builtin-plugins/', import.meta.url).href, fetchImpl = (...a) => fetch(...a) } = {}) {
    this.store = store; this.builtinBase = builtinBase; this.fetch = fetchImpl; this.builtinCache = null;
  }
  async builtins() {
    if (this.builtinCache) return this.builtinCache;
    const out = new Map();
    try {
      const index = await (await this.fetch(`${this.builtinBase}index.json`)).json();
      for (const id of index.plugins ?? []) {
        if (!ID_PATTERN.test(id)) continue;
        try { const manifest = await (await this.fetch(`${this.builtinBase}${id}/plugin.json`)).json(); validateManifest(manifest, null); if (manifest.id === id) out.set(id, manifest); } catch {}
      }
    } catch {}
    return (this.builtinCache = out);
  }
  /** Source text of a plugin's entry file, from the built-in set or from OPFS. */
  async readEntrySource(plugin) {
    if (plugin.builtin) { const r = await this.fetch(`${this.builtinBase}${plugin.id}/${plugin.manifest.entry}`); if (!r.ok) throw new Error(`built-in entry missing (${r.status})`); return r.text(); }
    return this.store.readText(`${this.dir(plugin.id)}/${plugin.manifest.entry}`);
  }
  dir(id) { return `${PLUGIN_ROOT}/${id}`; }
  profileDir(profile) { if (!validProfileName(profile)) throw new TypeError('Invalid profile name.'); return `${PROFILE_ROOT}/${profile}`; }

  async list() {
    let entries = []; try { entries = await this.store.list(PLUGIN_ROOT); } catch { /* no plugins installed yet: built-ins still apply */ }
    const out = [];
    for (const entry of entries) {
      if (entry.kind !== 'directory' || entry.name.startsWith('.')) continue;
      try {
        const manifest = await this.store.readJson(`${this.dir(entry.name)}/plugin.json`, null);
        if (!manifest) throw new PluginError('bad-manifest', 'plugin.json is missing.');
        validateManifest(manifest, null);
        if (manifest.id !== entry.name) throw new PluginError('bad-manifest', 'plugin.json id does not match its directory.');
        out.push({ id: manifest.id, manifest, valid: true, runnable: entryRunnable(manifest), development: !!(await this.store.readJson(`${this.dir(entry.name)}/.cordial-development`, null)) });
      } catch (error) { out.push({ id: entry.name, manifest: null, valid: false, runnable: false, error: error.message }); }
    }
    for (const [id, manifest] of await this.builtins()) if (!out.some(p => p.id === id)) out.push({ id, manifest, valid: true, runnable: entryRunnable(manifest), builtin: true });
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  async install(archiveBytes) { return this.installFiles(unpackPlugin(archiveBytes)); }

  /** Install an already-unpacked plugin (from an archive, or from a folder chosen for development). */
  async installFiles({ manifest, files }) {
    const target = this.dir(manifest.id);
    const previous = await this.store.readJson(`${target}/plugin.json`, null);
    try { await this.store.remove(target, true); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
    try {
      for (const [path, data] of files) await this.store.writeBytes(`${target}/${path}`, data);
    } catch (error) { try { await this.store.remove(target, true); } catch {} throw error; }
    // An update must never keep a capability the new manifest stopped asking for.
    for (const profile of await this.profiles()) {
      const grants = await this.grants(profile);
      if (grants[manifest.id]) { grants[manifest.id] = grants[manifest.id].filter(c => (manifest.capabilities ?? []).includes(c)); await this.saveGrants(profile, grants); }
    }
    return { manifest, updated: !!previous, previousVersion: previous?.version ?? null, files: files.size };
  }

  async remove(id) {
    if (!ID_PATTERN.test(id)) throw new PluginError('bad-id', 'Invalid plugin id.');
    if ((await this.builtins()).has(id) && !(await this.store.readJson(`${this.dir(id)}/plugin.json`, null))) throw new PluginError('builtin', 'Built-in plugins cannot be removed; turn them off instead.');
    try { await this.store.remove(this.dir(id), true); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
    for (const profile of await this.profiles()) {
      const grants = await this.grants(profile); if (id in grants) { delete grants[id]; await this.saveGrants(profile, grants); }
      const enabled = await this.enabledMap(profile); if (id in enabled) { delete enabled[id]; await this.store.writeJson(`${this.profileDir(profile)}/plugin-enabled.json`, enabled); }
      try { await this.store.remove(`${this.profileDir(profile)}/plugins/${id}`, true); } catch {}
    }
  }

  async profiles() { try { return (await this.store.list(PROFILE_ROOT)).filter(e => e.kind === 'directory' && validProfileName(e.name)).map(e => e.name); } catch { return []; } }

  async enabledMap(profile) { return this.store.readJson(`${this.profileDir(profile)}/plugin-enabled.json`, {}); }
  async isEnabled(profile, id) { const m = await this.enabledMap(profile); return m['*'] !== false && (m[id] ?? pluginDefaultEnabled(id)); }
  async setEnabled(profile, id, enabled) {
    const m = await this.enabledMap(profile);
    if (enabled === pluginDefaultEnabled(id)) delete m[id]; else m[id] = enabled;
    await this.store.writeJson(`${this.profileDir(profile)}/plugin-enabled.json`, m);
  }

  async grants(profile) { const g = await this.store.readJson(`${this.profileDir(profile)}/plugin-grants.json`, {}); return g && typeof g === 'object' ? g : {}; }
  async saveGrants(profile, grants) { await this.store.writeJson(`${this.profileDir(profile)}/plugin-grants.json`, grants); }
  /** Replace a plugin's grants in one profile. Only capabilities it requested can be granted. */
  async setGrants(profile, manifest, caps) {
    const allowed = caps.filter(c => (manifest.capabilities ?? []).includes(c));
    const grants = await this.grants(profile);
    if (allowed.length) grants[manifest.id] = [...new Set(allowed)].sort(); else delete grants[manifest.id];
    await this.saveGrants(profile, grants);
    return allowed;
  }
  /** requested ∩ granted; default deny when the plugin is absent from the file. */
  async effectiveCapabilities(profile, manifest) {
    const granted = (await this.grants(profile))[manifest.id] ?? [];
    return (manifest.capabilities ?? []).filter(c => granted.includes(c));
  }

  async preferences(profile, manifest) {
    const saved = await this.store.readJson(`${this.profileDir(profile)}/plugins/${manifest.id}/preferences.json`, {});
    const out = {};
    for (const p of manifest.preferences ?? []) out[p.key] = p.key in saved && validatePreferenceValue(p, saved[p.key]) ? saved[p.key] : preferenceDefault(p);
    return out;
  }
  /** "Restore defaults": forget every saved answer for this plugin in this profile. */
  async resetPreferences(profile, manifest) {
    try { await this.store.remove(`${this.profileDir(profile)}/plugins/${manifest.id}/preferences.json`); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
  }
  async savePreference(profile, manifest, key, value) {
    const p = (manifest.preferences ?? []).find(x => x.key === key);
    if (!p || !validatePreferenceValue(p, value)) throw new PluginError('bad-preference', 'That value is not valid for this preference.');
    const path = `${this.profileDir(profile)}/plugins/${manifest.id}/preferences.json`;
    const saved = await this.store.readJson(path, {}); saved[key] = value;
    await this.store.writeJson(path, saved);
  }
}

// ------------------------------------------------------------------ broker ---
const encoder = new TextEncoder();
export class Broker {
  /**
   * env: { flags():[{key,value,source}], setFlags(id, values), log(id, line), notify(id, summary, body),
   *        openUrl(id, url), state():object, settings: {get(id), set(id, value)}, preferences(id) }
   */
  constructor(env, { callsPerSecond = 200 } = {}) {
    this.env = env; this.callsPerSecond = callsPerSecond;
    this.declared = new Map(); // event name -> owner plugin id
    this.subscribers = new Map(); // event name -> Set<plugin id>
    this.lifecycle = new Set(); this.push = () => {};
    this.windows = new Map();
  }
  admit(id) {
    const now = Date.now(); const w = this.windows.get(id) || { start: now, n: 0 };
    if (now - w.start >= 1000) { w.start = now; w.n = 0; }
    w.n += 1; this.windows.set(id, w);
    return w.n <= this.callsPerSecond;
  }
  async handle(plugin, request) {
    const id = Number.isSafeInteger(request?.id) ? request.id : 0;
    if (!request || typeof request.method !== 'string') return { id, status: 'error', message: 'malformed request' };
    const capability = METHOD_CAPABILITY[request.method];
    if (!capability) return { id, status: 'error', message: `unknown method ${request.method}` };
    if (!plugin.capabilities.has(capability)) return { id, status: 'denied', capability };
    if (!this.admit(plugin.id)) return { id, status: 'error', message: 'rate limited' };
    const params = request.params && typeof request.params === 'object' ? request.params : {};
    const ok = (result = null) => ({ id, status: 'ok', result });
    const bad = (message) => ({ id, status: 'error', message });
    try {
      switch (request.method) {
        case 'flags.list': return ok(await this.env.flags());
        case 'flags.get': { const f = (await this.env.flags()).find(x => x.key === params.key); return ok(f ? { value: f.value, source: f.source } : null); }
        case 'flags.set': {
          if (!params.values || typeof params.values !== 'object' || Array.isArray(params.values)) return bad('flags.set needs {values:{...}}');
          const FLAG = /^(FFlag|FInt|FString|FLog|DFFlag|DFInt|DFString|DFLog|SFFlag)[A-Za-z0-9_]{1,120}$/;
          for (const [k, v] of Object.entries(params.values)) {
            if (!FLAG.test(k)) return bad(`invalid flag name ${k}`);
            if (!['string', 'number', 'boolean'].includes(typeof v)) return bad(`invalid value for ${k}`);
          }
          await this.env.setFlags(plugin.id, params.values); return ok();
        }
        case 'flags.setDynamic': return bad('dynamic flags need the running native engine and are not available in the browser runtime');
        case 'log.write': { const line = String(params.message ?? '').slice(0, 4096).replace(CONTROL, ' '); await this.env.log(plugin.id, line); return ok(); }
        case 'lifecycle.subscribe': this.lifecycle.add(plugin.id); return ok();
        case 'state.get': return ok(await this.env.state());
        case 'presence.set': case 'presence.clear': return bad('Discord Rich Presence needs the native Discord IPC socket and is not available in the browser');
        case 'notify.send': { const s = String(params.summary ?? '').slice(0, 120).replace(CONTROL, ' '); if (!s) return bad('notify.send needs a summary'); await this.env.notify(plugin.id, s, String(params.body ?? '').slice(0, 400).replace(CONTROL, ' ')); return ok(); }
        case 'url.open': {
          let url; try { url = new URL(String(params.url)); } catch { return bad('url.open needs a valid url'); }
          if (url.protocol !== 'https:') return bad('only https addresses can be opened'); await this.env.openUrl(plugin.id, url.href); return ok();
        }
        case 'assets.override': return bad('asset overrides are not available in the browser runtime');
        case 'settings.get': return ok(await this.env.settings.get(plugin.id));
        case 'settings.set': { const text = JSON.stringify(params.value ?? null); if (encoder.encode(text).length > 65536) return bad('settings too large'); await this.env.settings.set(plugin.id, params.value ?? null); return ok(); }
        case 'preferences.get': return ok(await this.env.preferences(plugin.id));
        case 'events.declare': {
          const name = String(params.name ?? ''); if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(name)) return bad('invalid event name');
          const full = `${plugin.id}.${name}`; this.declared.set(full, plugin.id); return ok({ type: full });
        }
        case 'events.subscribe': {
          const type = String(params.type ?? ''); if (!this.declared.has(type)) return bad('no plugin declared that event');
          (this.subscribers.get(type) ?? this.subscribers.set(type, new Set()).get(type)).add(plugin.id); return ok();
        }
        case 'events.publish': {
          const type = `${plugin.id}.${String(params.name ?? '')}`; if (!this.declared.has(type)) return bad('declare the event before publishing it');
          for (const target of this.subscribers.get(type) ?? []) this.push(target, { event: 'plugin.event', payload: { type, data: params.data ?? null } });
          return ok();
        }
        default: return bad('unhandled');
      }
    } catch (error) { return bad(String(error?.message || error)); }
  }
  /** Core lifecycle events (client.launch / client.ready / client.shutdown) to subscribers. */
  emitLifecycle(event, payload = {}) { for (const id of this.lifecycle) this.push(id, { event, payload }); }
  forget(id) { this.lifecycle.delete(id); for (const s of this.subscribers.values()) s.delete(id); for (const [name, owner] of this.declared) if (owner === id) this.declared.delete(name); }
}

/** Build an installable plugin from a chosen folder (development): Map of relative path -> bytes. */
export function pluginFromFolder(entries) {
  const files = new Map(entries);
  let root = '';
  if (!files.has('plugin.json')) {
    const tops = new Set([...files.keys()].map(p => p.split('/')[0]));
    if (tops.size === 1 && files.has(`${[...tops][0]}/plugin.json`)) root = `${[...tops][0]}/`;
  }
  const unwrapped = new Map([...files].filter(([p]) => p.startsWith(root)).map(([p, d]) => [checkPath(p.slice(root.length)), d]));
  let total = 0; for (const d of unwrapped.values()) { total += d.length; if (d.length > LIMITS.maxFileBytes || total > LIMITS.maxTotalBytes || unwrapped.size > LIMITS.maxEntries) throw new PluginError('too-large', 'The folder is too large to be a plugin.'); }
  const raw = unwrapped.get('plugin.json'); if (!raw) throw new PluginError('bad-manifest', 'The folder has no plugin.json.');
  let manifest; try { manifest = JSON.parse(decoder.decode(raw)); } catch { throw new PluginError('bad-manifest', 'plugin.json is not valid JSON.'); }
  validateManifest(manifest, unwrapped);
  return { manifest, files: unwrapped };
}
