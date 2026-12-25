// Settings → Plugins. All plugin-controlled strings are written with textContent;
// nothing a manifest says is ever parsed as HTML.
import { PROFILE_ROOT } from './browser-store.js';
import { PluginRegistry, Broker, CAPABILITIES, CAPABILITY_DESCRIPTIONS, PluginError, pluginFromFolder } from './plugin-host.js';
import { PluginRuntime } from './plugin-runtime.js';

const LOG_LINES = 200;
const STATE_LABEL = { running: 'Running', finished: 'Finished', stopped: 'Stopped', restarting: 'Restarting…', crashed: 'Crashed', unsupported: 'Needs a JavaScript build', invalid: 'Invalid' };

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

export function createPluginsUi({ store, $, toast, getProfile, getSessionState, appendLog, readFlags, workerUrl }) {
  const registry = new PluginRegistry(store);
  const logs = new Map();
  const profileDir = () => `${PROFILE_ROOT}/${getProfile()}`;
  const pluginFile = (id, name) => `${profileDir()}/plugins/${id}/${name}`;
  const remember = (id, line) => { const l = logs.get(id) || []; l.push(`${new Date().toLocaleTimeString()} ${line}`); if (l.length > LOG_LINES) l.shift(); logs.set(id, l); };
  let openDetails = new Set();

  const env = {
    flags: async () => { const flags = await readFlags(); return Object.entries(flags).map(([key, value]) => ({ key, value: String(value), source: 'profile' })); },
    setFlags: async (id, values) => { const path = pluginFile(id, 'flags.json'); const cur = await store.readJson(path, {}); await store.writeJson(path, { ...cur, ...values }); },
    log: async (id, line) => { remember(id, line); appendLog(`[plugin:${id}] ${line}`); },
    notify: async (id, summary, body) => {
      remember(id, `notification: ${summary}`);
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification(`${id}: ${summary}`, { body });
      else toast(`${id}: ${summary}`, 6000);
    },
    openUrl: async (id, url) => { if (confirm(`Plugin “${id}” wants to open:\n${url}\n\nOpen it in a new tab?`)) window.open(url, '_blank', 'noopener,noreferrer'); },
    state: async () => ({ profile: getProfile(), session: getSessionState(), runtime: 'browser' }),
    settings: { get: id => store.readJson(pluginFile(id, 'settings.json'), null), set: (id, value) => store.writeJson(pluginFile(id, 'settings.json'), value) },
    preferences: async id => { const p = (await registry.list()).find(x => x.id === id); return p?.valid ? registry.preferences(getProfile(), p.manifest) : {}; },
  };
  const broker = new Broker(env);
  const runtime = new PluginRuntime({ registry, broker, store, workerUrl, onChange: () => void refresh() });

  /** Flags plugins contributed with flags.set; merged *under* the user's own flags at launch. */
  async function collectFlags() {
    const merged = {};
    for (const p of await registry.list()) {
      if (!p.valid || !(await registry.isEnabled(getProfile(), p.id))) continue;
      if (!(await registry.effectiveCapabilities(getProfile(), p.manifest)).includes('flags.write')) continue;
      Object.assign(merged, await store.readJson(pluginFile(p.id, 'flags.json'), {}));
    }
    return merged;
  }

  function consentDialog(manifest, preselected = []) {
    return new Promise(resolve => {
      const caps = manifest.capabilities ?? [];
      const chosen = new Set(preselected);
      const dialog = h('dialog', { class: 'adw-dialog plugin-consent', 'aria-labelledby': 'plugin-consent-title' });
      const rows = caps.map(cap => h('label', { class: 'preference-row' },
        h('span', {}, h('strong', { text: cap }), h('small', { text: CAPABILITY_DESCRIPTIONS[cap] || '' })),
        h('input', { type: 'checkbox', class: 'adw-switch', checked: chosen.has(cap), onchange: e => (e.target.checked ? chosen.add(cap) : chosen.delete(cap)) })));
      dialog.append(h('form', { method: 'dialog', class: 'dialog-form' },
        h('h3', { id: 'plugin-consent-title', text: `Permissions for ${manifest.name}` }),
        h('p', { class: 'page-description', text: caps.length ? `${manifest.name} asks for the permissions below. Everything is off until you allow it, and this choice applies only to the “${getProfile()}” profile.` : `${manifest.name} asks for no permissions.` }),
        h('div', { class: 'preferences-group' }, rows),
        h('div', { class: 'dialog-actions' },
          h('button', { class: 'pill-button secondary-button', value: 'cancel', text: caps.length ? 'Allow nothing' : 'Close', onclick: () => resolve([]) }),
          caps.length ? h('button', { class: 'pill-button primary-button', value: 'ok', text: 'Allow selected', onclick: () => resolve([...chosen]) }) : null)));
      dialog.addEventListener('close', () => { dialog.remove(); resolve([...chosen].filter(() => dialog.returnValue === 'ok')); });
      document.body.append(dialog); dialog.showModal();
    });
  }

  async function installFile(file) {
    if (!/\.tar\.zst(d)?$/i.test(file.name)) { toast('Choose a .tar.zst plugin archive.'); return; }
    try {
      const result = await registry.install(new Uint8Array(await file.arrayBuffer()));
      toast(`${result.updated ? 'Updated' : 'Installed'} ${result.manifest.name}${result.manifest.version ? ' ' + result.manifest.version : ''}.`);
      const existing = await registry.effectiveCapabilities(getProfile(), result.manifest);
      const granted = await consentDialog(result.manifest, existing);
      await registry.setGrants(getProfile(), result.manifest, granted);
      await runtime.reconcile();
    } catch (error) {
      toast(error instanceof PluginError ? `Plugin rejected: ${error.message}` : `Plugin install failed: ${error.message}`, 8000);
    }
    await refresh();
  }

  function preferenceControl(manifest, p, current) {
    const save = async value => { try { await registry.savePreference(getProfile(), manifest, p.key, value); } catch (e) { toast(e.message); } };
    let control;
    if (p.type === 'bool') control = h('input', { type: 'checkbox', class: 'adw-switch', checked: current === true, onchange: e => void save(e.target.checked) });
    else if (p.type === 'int') control = h('input', { type: 'number', class: 'adw-spin', value: current, min: p.minimum, max: p.maximum, step: p.step || 1, onchange: e => void save(Number(e.target.value)) });
    else if (p.type === 'choice') control = h('select', { onchange: e => void save(e.target.value) }, p.options.map(o => h('option', { value: o.value, text: o.label, selected: o.value === current })));
    else control = h('input', { type: 'text', class: 'adw-entry', value: current, maxlength: 1024, onchange: e => void save(e.target.value) });
    return h('label', { class: 'preference-row' }, h('span', {}, h('strong', { text: p.title }), p.description ? h('small', { text: p.description }) : null), control);
  }

  async function card(plugin, master) {
    const profile = getProfile();
    if (!plugin.valid) return h('div', { class: 'plugin-card plugin-invalid' }, h('div', { class: 'preference-row' }, h('span', {}, h('strong', { text: plugin.id }), h('small', { text: `Not a valid plugin: ${plugin.error}` })),
      h('button', { class: 'pill-button secondary-button', text: 'Remove', onclick: () => void remove(plugin.id, plugin.id) })));
    const { manifest } = plugin;
    const enabled = await registry.isEnabled(profile, plugin.id);
    const effective = new Set(await registry.effectiveCapabilities(profile, manifest));
    const detail = runtime.statusDetail(plugin.id);
    const state = !enabled ? 'stopped' : detail.state;
    const open = openDetails.has(plugin.id);
    const toggle = h('input', { type: 'checkbox', class: 'adw-switch', checked: enabled && master, disabled: !master, 'aria-label': `Enable ${manifest.name}`,
      onchange: async e => { await registry.setEnabled(profile, plugin.id, e.target.checked); toast(`${manifest.name} ${e.target.checked ? 'enabled' : 'disabled'} for ${profile}.`); await runtime.reconcile(); await refresh(); } });
    const header = h('div', { class: 'preference-row plugin-row' },
      h('span', {}, h('strong', { text: `${manifest.name}${manifest.version ? ' ' + manifest.version : ''}` }),
        h('small', { text: `${plugin.id}${plugin.builtin ? ' · Built-In' : ''}${plugin.development ? ' · Development' : ''} · ${(manifest.capabilities ?? []).length ? `${effective.size} of ${(manifest.capabilities ?? []).length} permissions granted` : 'Requests no capabilities'}${detail.error && state !== 'stopped' ? ' · ' + detail.error : ''}` })),
      h('span', { class: `plugin-state plugin-state-${state}`, text: STATE_LABEL[state] || state }),
      h('button', { class: 'flat-button', 'aria-expanded': String(open), text: open ? 'Hide' : 'Details', onclick: () => { open ? openDetails.delete(plugin.id) : openDetails.add(plugin.id); void refresh(); } }),
      toggle);
    const wrapper = h('div', { class: 'plugin-card' }, header);
    if (!open) return wrapper;
    const body = h('div', { class: 'plugin-details' });
    if (manifest.description) body.append(h('p', { class: 'helper-text', text: manifest.description }));
    body.append(h('div', { class: 'group-title', text: 'Permissions' }));
    for (const cap of manifest.capabilities ?? []) {
      body.append(h('label', { class: 'preference-row' }, h('span', {}, h('strong', { text: cap }), h('small', { text: CAPABILITY_DESCRIPTIONS[cap] || '' })),
        h('input', { type: 'checkbox', class: 'adw-switch', checked: effective.has(cap), 'aria-label': `Allow ${cap}`,
          onchange: async e => { const next = new Set(effective); e.target.checked ? next.add(cap) : next.delete(cap); await registry.setGrants(profile, manifest, [...next]); await runtime.reconcile(); await refresh(); } })));
    }
    if (!(manifest.capabilities ?? []).length) body.append(h('div', { class: 'preference-row' }, h('span', {}, h('strong', { text: 'Requests no capabilities' }))));
    if ((manifest.preferences ?? []).length) {
      const values = await registry.preferences(profile, manifest);
      let group = null;
      for (const p of manifest.preferences) { if (p.group !== group) { group = p.group; if (group) body.append(h('div', { class: 'group-title', text: group })); else body.append(h('div', { class: 'group-title', text: 'Preferences' })); } body.append(preferenceControl(manifest, p, values[p.key])); }
      body.append(h('div', { class: 'preference-row' }, h('span', {}, h('strong', { text: 'Restore defaults' }), h('small', { text: 'Forget everything set here and use what the plugin suggests.' })),
        h('button', { class: 'pill-button secondary-button', type: 'button', text: 'Restore', onclick: async () => { await registry.resetPreferences(profile, manifest); toast('Preferences restored to the plugin\'s defaults.'); await refresh(); } })));
    }
    const lines = logs.get(plugin.id) || [];
    body.append(h('div', { class: 'group-title', text: 'Log' }), h('pre', { class: 'plugin-log', tabindex: '0', text: lines.length ? lines.slice(-50).join('\n') : 'Nothing logged yet. Plugins run while a game is running.' }));
    body.append(h('div', { class: 'dialog-actions' },
      h('button', { class: 'pill-button secondary-button', text: 'Review permissions…', onclick: async () => { const g = await consentDialog(manifest, [...effective]); await registry.setGrants(profile, manifest, g); await runtime.reconcile(); await refresh(); } }),
      plugin.builtin ? null : h('button', { class: 'pill-button secondary-button destructive', text: 'Remove', onclick: () => void remove(plugin.id, manifest.name) })));
    wrapper.append(body); return wrapper;
  }

  async function remove(id, name) {
    if (!confirm(`Remove the plugin “${name}”? Its permissions and preferences for every profile are deleted.`)) return;
    runtime.stop(id); await registry.remove(id); logs.delete(id); openDetails.delete(id); toast(`Removed ${name}.`); await refresh();
  }

  let rendering = null;
  async function refresh() {
    if (rendering) { rendering.again = true; return; }
    rendering = { again: false };
    try {
      const enabledMap = await registry.enabledMap(getProfile()); const master = enabledMap['*'] !== false;
      $('#plugins-enabled').checked = master;
      const plugins = await registry.list();
      const builtin = [], installed = [];
      for (const p of plugins) (p.builtin ? builtin : installed).push(await card(p, master));
      $('#plugins-builtin-list').replaceChildren(...builtin); $('#plugins-list').replaceChildren(...installed); $('#plugins-empty').hidden = installed.length > 0;
    } catch (error) { $('#plugins-list').replaceChildren(h('div', { class: 'empty-row', text: `Plugins unavailable: ${error.message}` })); }
    const again = rendering.again; rendering = null; if (again) await refresh();
  }

  $('#plugins-enabled').addEventListener('change', async e => {
    const m = await registry.enabledMap(getProfile()); if (e.target.checked) delete m['*']; else m['*'] = false;
    await store.writeJson(`${profileDir()}/plugin-enabled.json`, m); await runtime.reconcile(); await refresh();
  });
  async function installFolder(fileList) {
    try {
      const entries = []; let bytes = 0;
      for (const file of fileList) {
        const rel = file.webkitRelativePath || file.name;
        if (/(^|\/)(\.git|node_modules)\//.test(rel)) continue;
        bytes += file.size; if (bytes > 64 * 1024 * 1024) throw new PluginError('too-large', 'The folder is too large to be a plugin.');
        entries.push([rel, new Uint8Array(await file.arrayBuffer())]);
      }
      const plugin = pluginFromFolder(entries);
      await registry.installFiles(plugin);
      await store.writeJson(`${registry.dir(plugin.manifest.id)}/.cordial-development`, { installed_from_folder: true });
      toast(`Added ${plugin.manifest.name} (Development).`);
      const granted = await consentDialog(plugin.manifest, await registry.effectiveCapabilities(getProfile(), plugin.manifest));
      await registry.setGrants(getProfile(), plugin.manifest, granted); await runtime.reconcile();
    } catch (error) { toast(error instanceof PluginError ? `Plugin rejected: ${error.message}` : `Could not add the folder: ${error.message}`, 8000); }
    await refresh();
  }
  $('#plugin-folder').addEventListener('click', () => $('#plugin-folder-input').click());
  $('#plugin-folder-input').addEventListener('change', async e => { const files = [...e.target.files]; e.target.value = ''; if (files.length) await installFolder(files); });
  $('#plugin-install').addEventListener('click', () => $('#plugin-file').click());
  $('#plugin-file').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await installFile(f); });

  return { registry, broker, runtime, refresh, collectFlags, installFile, emitLifecycle: (event, payload) => broker.emitLifecycle(event, payload) };
}
