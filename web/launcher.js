import { CordialBrowserHostBridge } from './host-bridge.js';
import { BrowserStore, BUILD_ROOT, PLUGIN_ROOT, PROFILE_ROOT, SHELL_CONFIG, validProfileName } from './browser-store.js';
import { SessionVault, cordialCookieStoreText, normalizeRobloxCookie } from './session-vault.js';
import { escapeHtml as safeText, highlightJson, validateFastFlags } from './fastflags-editor.js';
import { enterGameFocus, leaveGameFocus } from './keyboard-focus.js';
import { installPackage, ApkError } from './apk-installer.js';
import { SessionSupervisor } from './session-supervisor.js';
import { createPluginsUi } from './plugins-ui.js';
import { createVersionsUi } from './versions-ui.js';
import { QuickLogin, popupSignIn, CONFIRM_CODE_URL, LoginError } from './roblox-login.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const DEFAULTS = Object.freeze({
  appearance: 'system', profile: 'default', gamemode: true, throttle: 'visible',
  pointer_acceleration: 'always', graphics: 'automatic',
  graphics_optimization_mode: 'balanced', present_mode: 'mailbox',
  frame_rate_limit: 'display', gamepad: true, audio_output: '', audio_input: '',
  mangohud: false, vkbasalt: false, unpacked_plugins: [],
  title_bar: 'always', fullscreen_accel: 'F11', record_session: false,
  record_audio: false, login_relay: '', close_on_leave: false, auto_restart_after_crash: false, carry_launch_ticket: false
});

const store = new BrowserStore();
const vault = new SessionVault({ store });
let config = structuredClone(DEFAULTS);
let activeProfile = 'default';
let importedBuild = null;
let worker = null;
let host = null;
let supervisor = null;
let pluginLifecycle = () => {};
let runtimeReady = false;
let runtimeLaunchRequested = false;
let pendingGestureAction = null;
let toastTimer = null;
let doctorReport = '';
let diagnosticsEnabled = false;

function toast(message, timeout = 4200) {
  const node = $('#toast'); node.textContent = message; node.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { node.hidden = true; }, timeout);
}
function appendLog(message) {
  const line = String(message ?? '').replace(/\r/g, '');
  supervisor?.note(line);
  if (line.includes('[AAudio]') && line.includes('opened at')) {
    const rate = line.match(/(\d+) Hz/); if (rate) $('#audio-rate').textContent = `${Number(rate[1]).toLocaleString()} Hz (host negotiated)`;
    if (line.includes('Stereo output')) $('#audio-output-status').textContent = 'Browser AudioWorklet output active';
  }
  if (line.includes('[AAudio] Microphone permission granted')) $('#microphone-state').textContent = 'Active';
  if (line.includes('[AAudio] Microphone capture stopped')) $('#microphone-state').textContent = 'Not active';
  if (line.includes('[AAudio] Microphone unavailable')) $('#microphone-state').textContent = 'Unavailable / denied';
  const pre = $('#runtime-log');
  pre.textContent += `${pre.textContent ? '\n' : ''}${line}`;
  if (pre.textContent.length > 160000) pre.textContent = pre.textContent.slice(-120000);
  pre.scrollTop = pre.scrollHeight;
  if (diagnosticsEnabled) $('#runtime-metrics').textContent = `Last host message: ${new Date().toLocaleTimeString()}`;
}
function setLaunchStatus(text, error = false) {
  const node = $('#launch-status'); node.textContent = text; node.classList.toggle('error-text', error);
  $('#runtime-state').textContent = text;
}
function applyTheme() { document.documentElement.dataset.theme = ['light','dark','system'].includes(config.appearance) ? config.appearance : 'system'; }
function profileDir(name = activeProfile) { return `${PROFILE_ROOT}/${name}`; }

async function saveConfig() {
  config.profile = activeProfile;
  await store.saveShellConfig(config);
}
async function ensureProfile(name) {
  await store.ensureProfile(name);
  return name;
}
async function refreshProfiles() {
  const profiles = await store.listProfiles();
  const container = $('#profile-list'); container.replaceChildren();
  for (const name of profiles) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = `menu-item${name === activeProfile ? ' selected' : ''}`;
    button.innerHTML = `<span class="profile-dot" aria-hidden="true">${name === activeProfile ? '●' : '○'}</span><span></span>`;
    button.lastElementChild.textContent = name;
    button.addEventListener('click', () => void switchProfile(name));
    container.append(button);
  }
  $('#profile-label').textContent = activeProfile;
  // The native launcher only shows a caption when the selected profile has
  // something actionable to say (e.g. a pinned build); do not add a generic
  // profile label to the otherwise empty centre of the window.
  $('#profile-note').hidden = true;
  $('#profile-note').textContent = '';
  $('#settings-profile-caption').textContent = `Profile: ${activeProfile}`;
  $('#flags-path').textContent = `~/.local/share/cordial/profiles/${activeProfile}/flags.json`;
  $('#profile-popover').hidden = true;
  $('#profile-trigger').setAttribute('aria-expanded', 'false');
}

async function switchProfile(name) {
  if (!validProfileName(name)) return;
  if (worker && !$('#runtime-view').hidden) {
    toast('Stop the running game before switching profiles.'); return;
  }
  await ensureProfile(name);
  activeProfile = name;
  config.profile = name;
  await saveConfig();
  await refreshProfiles();
  await loadProfileUi();
  $('#profile-popover').hidden = true;
  toast(`Profile changed to ${name}`);
}

async function createProfile(name) {
  if (!validProfileName(name)) throw new TypeError('Profile name must use letters, numbers, hyphens, or underscores (1–64 characters).');
  const profiles = await store.listProfiles();
  if (profiles.includes(name)) throw new Error(`A profile named “${name}” already exists.`);
  await ensureProfile(name);
  await switchProfile(name);
}

async function deleteProfile() {
  if (worker && !$('#runtime-view').hidden) { toast('Stop the running game before deleting its profile.'); return; }
  const name = activeProfile;
  if (!confirm(`Delete profile “${name}” and its local app data, flags, plugins and encrypted session? This cannot be undone.`)) return;
  await store.remove(profileDir(name), true);
  const remaining = await store.listProfiles();
  activeProfile = remaining[0] || 'default';
  // Native Cordial falls back to the default profile when the last profile is
  // removed. Recreate its empty browser mirror immediately so the editor and
  // the next guest staging pass have a valid XDG profile directory.
  await ensureProfile(activeProfile);
  config.profile = activeProfile;
  await saveConfig();
  await refreshProfiles();
  await loadProfileUi();
  toast(`Deleted profile ${name}`);
}

function syncFlagHighlight() {
  const textarea = $('#flags-editor'); const pre = $('#flags-highlight');
  pre.querySelector('code').innerHTML = `${highlightJson(textarea.value)}\n`;
  pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft;
}
async function loadProfileUi() {
  const flags = await store.readText(`${profileDir()}/flags.json`).catch(error => error?.name === 'NotFoundError' ? '{}\n' : Promise.reject(error));
  $('#flags-editor').value = flags;
  syncFlagHighlight();
  $('#flags-status').textContent = 'Loaded from profile';
  await refreshSessionStatus();
  await refreshPluginsStatus();
}

function humanBytes(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
async function refreshStoredData() {
  try {
    const bytes = await store.engineDataBytes(activeProfile);
    $('#stored-data-detail').textContent = bytes === 0
      ? `Nothing stored for the ${activeProfile} profile yet.`
      : `${humanBytes(bytes)} for the ${activeProfile} profile. It is downloaded again as you use Roblox.`;
    $('#stored-data-clear').disabled = bytes === 0;
  } catch { $('#stored-data-detail').textContent = 'Stored data size unavailable.'; }
  try {
    const record = await store.readJson(`${profileDir()}/session-cookie.enc`, null);
    $('#saved-signin-state').textContent = record ? 'Saved' : 'Not saved';
  } catch { $('#saved-signin-state').textContent = 'Unavailable'; }
}
async function clearStoredData() {
  if (runtimeLaunchRequested) { toast('Stop the game before clearing its stored data.'); return; }
  if (!confirm(`Clear Roblox's stored data for profile “${activeProfile}”? You stay signed in.`)) return;
  const freed = await store.clearEngineData(activeProfile);
  await refreshStoredData();
  toast(`Cleared ${humanBytes(freed)} of stored data.`);
}

const pluginsUi = createPluginsUi({
  store, $, toast, appendLog: message => appendLog(message),
  getProfile: () => activeProfile,
  getSessionState: () => supervisor?.state ?? 'idle',
  readFlags: async () => { try { return await store.readJson(`${profileDir()}/flags.json`, {}); } catch { return {}; } },
});
pluginLifecycle = (event, payload) => pluginsUi.emitLifecycle(event, payload);

async function refreshSessionStatus() {
  try {
    const record = await store.readJson(`${profileDir()}/session-cookie.enc`, null);
    $('#session-status').textContent = record ? `Encrypted session imported ${new Date(record.updated_at).toLocaleDateString()}` : 'No imported session';
  } catch { $('#session-status').textContent = 'Session status unavailable'; }
  $('#session-cookie').value = '';
  await refreshStoredData();
}

function pluginDefaultEnabled(id) { return id !== 'fps-flex'; }
async function refreshPluginsStatus() { await pluginsUi?.refresh(); }

function syncSettingsControls() {
  $$('[data-config]').forEach(control => {
    const key = control.dataset.config;
    if (control.type === 'checkbox') control.checked = !!config[key];
    else if (typeof config[key] === 'string') control.value = config[key];
  });
  $('#diagnostics-toggle').checked = diagnosticsEnabled;
  $('#vkbasalt-toggle').checked = !!config.vkbasalt;
  $('#audio-output-status').textContent = config.audio_output || 'Browser default output';
  $('#audio-input-status').textContent = config.audio_input || 'Browser default microphone';
}

async function loadSelectedBuild() {
  try {
    const selected = await store.readJson(`${BUILD_ROOT}/selected-build.json`, null);
    if (!selected?.sha256 || !/^[0-9a-f]{64}$/.test(selected.sha256)) { importedBuild = null; }
    else importedBuild = selected;
  } catch { importedBuild = null; }
  void updateBuildStatus();
}
async function updateBuildStatus(progress) {
  if (!importedBuild) { $('#build-status').textContent = 'No browser build imported'; return; }
  const ext = importedBuild.extension?.toUpperCase() || 'APK';
  const name = importedBuild.original_name || ext;
  if (progress) { $('#build-status').textContent = `${name} · ${progress}`; return; }
  const meta = await store.readJson(`${BUILD_ROOT}/.incoming/${importedBuild.sha256}/metadata.json`, null).catch(() => null);
  if (meta?.status === 'validated-x86_64') $('#build-status').textContent = `${name} · validated x86-64 · ${meta.package} ${meta.version_name || meta.version_code}`;
  else if (meta?.status === 'rejected') $('#build-status').textContent = `${name} · rejected: ${meta.reject_reason?.message || 'validation failed'}`;
  else $('#build-status').textContent = `${name} · imported, awaiting validation`;
}

/** Verify and unpack the selected package into the version store. */
async function validateSelectedBuild() {
  if (!importedBuild) return null;
  const label = { open: 'opening', unpack: 'unpacking', verify: 'verifying signature', extract: 'extracting x86-64 libraries', done: 'done' };
  try {
    const meta = await installPackage(store, importedBuild.sha256, { onProgress: (stage, detail) => void updateBuildStatus(`${label[stage] || stage}… ${detail || ''}`.trim()) });
    await updateBuildStatus();
    $('#launch-status').textContent = `Roblox ${meta.version_name || meta.version_code} is validated for x86-64. Press Roblox to launch.`;
    return meta;
  } catch (error) {
    await updateBuildStatus();
    $('#launch-status').textContent = error instanceof ApkError ? `Package rejected: ${error.message}` : `Validation failed: ${error.message}`;
    toast($('#launch-status').textContent);
    return null;
  }
}

async function importBuild(file) {
  const metadata = await store.importBuild(file);
  importedBuild = { sha256: metadata.sha256, extension: file.name.toLowerCase().endsWith('.xapk') ? 'xapk' : 'apk', original_name: metadata.original_name };
  await store.writeJson(`${BUILD_ROOT}/selected-build.json`, importedBuild);
  await updateBuildStatus();
  toast(`Imported ${file.name}; stored under SHA-256 ${metadata.sha256.slice(0, 12)}…`);
  await validateSelectedBuild();
}

async function saveSession() {
  const field = $('#session-cookie');
  const value = normalizeRobloxCookie(field.value);
  await vault.save(activeProfile, value);
  field.value = '';
  await refreshSessionStatus();
  toast(`Encrypted Roblox session saved to profile ${activeProfile}.`);
}
const versionsUi = createVersionsUi({
  store, $, toast, getSelected: () => importedBuild,
  selectBuild: async meta => {
    importedBuild = meta ? { sha256: meta.sha256, extension: meta.original_name?.toLowerCase().endsWith('.xapk') ? 'xapk' : 'apk', original_name: meta.original_name } : null;
    if (importedBuild) await store.writeJson(`${BUILD_ROOT}/selected-build.json`, importedBuild);
    else { try { await store.remove(`${BUILD_ROOT}/selected-build.json`); } catch {} }
    await updateBuildStatus();
  },
  revalidate: () => validateSelectedBuild(),
  isRunning: () => runtimeLaunchRequested,
  requestImport: () => $('#build-picker').click(),
});

let quickLogin = null;
async function finishSignIn(cookie) {
  await vault.save(activeProfile, normalizeRobloxCookie(cookie));
  await refreshSessionStatus();
  toast(`Signed in. The session is encrypted in this browser for profile ${activeProfile}.`);
}
async function startQuickLogin() {
  const dialog = $('#quicklogin-dialog'), status = $('#quicklogin-status'), codeBox = $('#quicklogin-code'), open = $('#quicklogin-open');
  try { quickLogin = new QuickLogin({ relay: config.login_relay }); } catch (error) { toast(error.message); $('#login-relay').focus(); return; }
  codeBox.textContent = '······'; status.textContent = 'Requesting a code…'; open.disabled = true; dialog.showModal();
  const session = quickLogin;
  try {
    const { code, expiresAt } = await session.start();
    codeBox.textContent = code; status.textContent = 'Open Roblox, enter the code, then approve on your device. Waiting…'; open.disabled = false;
    const cookie = await session.wait({ expiresAt, onStatus: s => { if (s === 'Linked') status.textContent = 'Code entered. Approve the sign-in on your device…'; } });
    await finishSignIn(cookie); dialog.close();
  } catch (error) {
    if (error instanceof LoginError && error.code === 'cancelled') return;
    codeBox.textContent = '······'; open.disabled = true; status.textContent = `${error.message} Close this window and try again.`;
  } finally { if (quickLogin === session) quickLogin = null; }
}
async function startPopupLogin() {
  try { await finishSignIn(await popupSignIn({ relay: config.login_relay })); }
  catch (error) { toast(error.message, 8000); }
}
$('#quicklogin-start').addEventListener('click', () => void startQuickLogin());
$('#popuplogin-start').addEventListener('click', () => void startPopupLogin());
$('#quicklogin-open').addEventListener('click', () => window.open(CONFIRM_CODE_URL, 'roblox-confirm', 'popup,width=520,height=700,noopener'));
$('#quicklogin-cancel').addEventListener('click', () => void quickLogin?.cancel());
$('#quicklogin-dialog').addEventListener('close', () => void quickLogin?.cancel());

async function clearSession() {
  if (!confirm(`Clear the saved Roblox session for profile “${activeProfile}”?`)) return;
  try { await vault.clear(activeProfile); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
  await refreshSessionStatus();
  toast('Saved session cleared.');
}

function openSettings(page = 'graphics') {
  $$('.settings-nav-item').forEach(button => button.classList.toggle('active', button.dataset.settingsPage === page));
  $$('.settings-page').forEach(section => section.classList.toggle('active', section.dataset.page === page));
  $('#settings-dialog').showModal();
  if (page === 'roblox') void versionsUi.refresh();
}
function selectSettingsPage(page) {
  $$('.settings-nav-item').forEach(button => button.classList.toggle('active', button.dataset.settingsPage === page));
  $$('.settings-page').forEach(section => section.classList.toggle('active', section.dataset.page === page));
  if (page === 'roblox') void versionsUi.refresh();
  if (page === 'plugins') void refreshPluginsStatus();
}

async function runDiagnostics() {
  const checks = [];
  const add = (level, what, detail) => checks.push({ level, what, detail });
  add(isSecureContext ? 'ok' : 'fail', 'Secure context', isSecureContext ? 'HTTPS or localhost context.' : 'Use HTTPS or localhost for OPFS, microphone and secure APIs.');
  add(self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined' ? 'ok' : 'fail', 'Cross-origin isolation / SharedArrayBuffer', self.crossOriginIsolated ? 'COOP/COEP isolation is active.' : 'COOP: same-origin and COEP: require-corp are required.');
  try { await navigator.storage.getDirectory(); add('ok','Origin Private File System','Persistent profile storage is available.'); }
  catch (error) { add('fail','Origin Private File System',error?.message || 'OPFS unavailable.'); }
  add(indexedDB ? 'ok' : 'fail','IndexedDB',indexedDB ? 'Available for the encrypted session-key vault.' : 'Unavailable; session encryption cannot persist.');
  add(typeof WebAssembly !== 'undefined' ? 'ok' : 'fail','WebAssembly',typeof WebAssembly !== 'undefined' ? 'Wasm runtime API exists.' : 'WebAssembly is unavailable.');
  const offscreen = typeof OffscreenCanvas !== 'undefined' && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';
  add(offscreen ? 'ok' : 'fail','OffscreenCanvas',offscreen ? 'The game canvas can be transferred to the Blink worker.' : 'OffscreenCanvas transfer is unavailable; worker-owned WebGL2 rendering cannot start.');
  add(typeof AudioWorkletNode !== 'undefined' && 'AudioWorkletNode' in self ? 'ok' : 'warn','AudioWorklet',typeof AudioWorkletNode !== 'undefined' ? 'Available for browser AAudio.' : 'AudioWorklet is unavailable in this context.');
  add(typeof navigator.keyboard?.lock === 'function' ? 'ok' : 'warn','Keyboard Lock API',typeof navigator.keyboard?.lock === 'function' ? 'Available; requested after fullscreen from the Play/Focus user gesture.' : 'Unavailable in this browser; canvas focus still works, but browser-reserved shortcuts cannot be locked.');
  add(!!navigator.mediaDevices?.getUserMedia ? 'ok' : 'warn','Microphone capture API',navigator.mediaDevices?.getUserMedia ? 'Available; permission is requested only on game capture start.' : 'getUserMedia is unavailable.');
  let webgl2 = false;
  try { const c = document.createElement('canvas'); const gl = c.getContext('webgl2'); webgl2 = !!gl; gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
  add(webgl2 ? 'ok' : 'fail','WebGL2',webgl2 ? 'WebGL2 context creation succeeded.' : 'WebGL2 is unavailable or blocked by the browser/GPU.');
  const blink = await assetExists('./build/cordial-blink.mjs');
  const wasm = await assetExists('./build/cordial-blink.wasm');
  add(blink && wasm ? 'ok' : 'fail','Blink browser build',blink && wasm ? 'Generated Blink Emscripten loader and Wasm file found.' : 'Missing generated web/build/cordial-blink.mjs and/or .wasm.');
  const runner = await assetExists('./build/cordial-run');
  add(runner ? 'ok' : 'fail','Guest cordial-run ELF',runner ? 'Guest loader artifact found.' : 'Missing web/build/cordial-run; build the x86-64 guest executable and stage it.');
  if (importedBuild) {
    const meta = await store.readJson(`${BUILD_ROOT}/.incoming/${importedBuild.sha256}/metadata.json`, null).catch(() => null);
    if (!meta) add('warn','Imported Roblox package','Selected build metadata is missing.');
    else if (meta.status === 'validated-x86_64') add('ok','Imported Roblox package',`${meta.package} ${meta.version_name || meta.version_code} validated: ${meta.signing?.schemes?.join('+') || 'signed'} signature verified, ${meta.extracted_files} files extracted (cert ${meta.signing?.cert_sha256?.slice(0, 12)}…).`);
    else if (meta.status === 'rejected') add('fail','Imported Roblox package',`${meta.original_name} was rejected: ${meta.reject_reason?.message || 'validation failed'}`);
    else add('warn','Imported Roblox package',`${meta.original_name} is stored but not validated yet; it is validated on import or at the next launch.`);
  } else add('warn','Roblox build store','No imported package selected.');
  const renderer = (() => { try { const g = new OffscreenCanvas(1, 1).getContext('webgl2'); return g ? g.getParameter(g.RENDERER) : null; } catch { return null; } })();
  add(renderer ? 'ok' : 'warn', 'WebGL2 on an OffscreenCanvas', renderer ? `Available (${renderer}). Roblox renders through GLES3; Vulkan is withheld so it picks that renderer.` : 'Unavailable. Cordial falls back to CPU software rendering (ANativeWindow_lock), which is much slower.');
  add(crypto?.subtle ? 'ok' : 'fail', 'Encrypted sign-in storage (WebCrypto)', crypto?.subtle ? 'A non-extractable key protects the saved session, like the keyring does natively.' : 'WebCrypto is unavailable; a session cannot be saved securely.');
  add(typeof DecompressionStream !== 'undefined' ? 'ok' : 'fail', 'Package extraction (DecompressionStream)', typeof DecompressionStream !== 'undefined' ? 'APK and XAPK packages can be unpacked in the browser.' : 'Unavailable; imported packages cannot be unpacked.');
  add(typeof Worker !== 'undefined' ? 'ok' : 'fail', 'Plugin runtime', typeof Worker !== 'undefined' ? 'Plugins that run code start in isolated Web Workers; no Deno is needed.' : 'Web Workers are unavailable, so plugins that run code cannot start.');
  try { const profiles = await store.list(PROFILE_ROOT); add(profiles.some(e => e.kind === 'directory') ? 'ok' : 'info', 'Profile', profiles.some(e => e.kind === 'directory') ? `${profiles.filter(e => e.kind === 'directory').length} profile(s) in this browser.` : 'No profile exists yet; one is created the first time you launch.'); }
  catch { add('info', 'Profile', 'No profile exists yet; one is created the first time you launch.'); }
  add('info','Host system checks','Wayland/X11, Vulkan driver, desktop keyring, Deno, and disk-level checks require the native host and are not observable from this webpage.');
  const fails = checks.filter(c => c.level === 'fail').length;
  const warns = checks.filter(c => c.level === 'warn').length;
  $('#doctor-summary').textContent = fails ? `${fails} problem${fails === 1 ? '' : 's'} block browser runtime startup; ${warns} warning${warns === 1 ? '' : 's'}.` : warns ? `${warns} browser warning${warns === 1 ? '' : 's'}; check the details below.` : 'No browser-host problems found.';
  $('#doctor-checks').innerHTML = checks.map(item => {
    const icon = item.level === 'ok' ? '✓' : item.level === 'fail' ? '!' : item.level === 'warn' ? '!' : 'i';
    return `<div class="doctor-check"><span class="check-icon check-${item.level}">${icon}</span><div><strong>${safeText(item.what)}</strong><small>${safeText(item.detail)}</small></div><span class="check-result">${item.level.toUpperCase()}</span></div>`;
  }).join('');
  doctorReport = `Cordial Browser Diagnostics\n${new Date().toISOString()}\n\n${checks.map(c => `${c.level.toUpperCase()}  ${c.what}\n      ${c.detail}`).join('\n')}\n\nThis is not the native cordial --doctor report.`;
}
async function assetExists(url) {
  try { const response = await fetch(url, { method: 'HEAD', cache: 'no-store' }); return response.ok; }
  catch { return false; }
}

function showRuntime() {
  $('#launcher-window').hidden = true;
  $('#runtime-view').hidden = false;
  $('#runtime-view').focus?.();
  $('#cordial-canvas').focus();
}
async function activateGameFocus() {
  const result = await enterGameFocus({
    target: $('#runtime-view'),
    onStatus: status => {
      if (status.keyboardLocked) appendLog('Keyboard Lock active; game owns all lockable keys. Escape/system-reserved shortcuts remain browser-controlled.');
      else if (status.reason === 'keyboard-lock-unavailable') appendLog('Keyboard Lock API unavailable; game canvas remains focused, but browser shortcuts are not captured.');
      else if (status.reason === 'keyboard-lock-denied') appendLog(`Keyboard Lock was denied: ${status.error?.message || 'unknown browser restriction'}`);
      else if (status.reason === 'fullscreen-denied') appendLog(`Fullscreen focus request was denied: ${status.error?.message || 'unknown browser restriction'}`);
      else if (status.reason === 'fullscreen-unavailable') appendLog('Fullscreen API unavailable; game canvas remains focused without Keyboard Lock.');
    }
  });
  return result;
}
function showLauncher() {
  $('#runtime-view').hidden = true;
  $('#launcher-window').hidden = false;
}
function requestGesture(action) {
  pendingGestureAction = action;
  const message = action?.url ? 'Cordial needs to open an external website.' : 'Cordial needs a browser permission or user action.';
  toast(message, 8000);
}

function startWorkerAndLaunch() {
  if (typeof HTMLCanvasElement === 'undefined' || typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') {
    setLaunchStatus('OffscreenCanvas transfer is required for browser rendering.', true);
    appendLog('Cannot launch: this browser does not support transferring the game canvas to the Blink worker.');
    return;
  }
  if (worker) {
    showRuntime();
    void activateGameFocus();
    if (runtimeReady) launchGuest();
    else runtimeLaunchRequested = true;
    return;
  }
  showRuntime();
  void activateGameFocus();
  $('#runtime-log').textContent = 'Starting Blink…';
  setLaunchStatus('Loading Blink WebAssembly…');
  try {
    worker = new Worker('./worker.js', { type: 'module' });
    const heartbeat = new Int32Array(new SharedArrayBuffer(16));
    worker.postMessage({ type: 'cordial-heartbeat', buffer: heartbeat.buffer });
    supervisor = createSupervisor(heartbeat);
    supervisor.begin();
    void pluginsUi.runtime.startProfile(activeProfile);
    $('#runtime-profile').textContent = activeProfile;
    host = new CordialBrowserHostBridge({ worker, onActionRequired: requestGesture, onLog: appendLog });
    // The host bridge transfers #cordial-canvas to the worker exactly once (a canvas can only be transferred once).
    appendLog(host.offscreenCanvas ? 'OffscreenCanvas transferred to Blink worker.' : 'OffscreenCanvas transfer is unavailable; browser GLES3 rendering cannot be started.');
    const audioPrepared = host.prepareAudioFromUserGesture();
    appendLog(`AudioContext preparation: ${audioPrepared ? 'requested' : 'unavailable'}`);
    if (host.audioContext?.sampleRate) $('#audio-rate').textContent = `${host.audioContext.sampleRate.toLocaleString()} Hz (host AudioContext)`;
    appendLog(`Browser capabilities: ${JSON.stringify(host.capabilities())}`);
    worker.onmessage = ({ data }) => {
      if (data.type === 'log') { appendLog(data.message); return; }
      if (data.type === 'status') { $('#runtime-state').textContent = data.message || 'Running'; setLaunchStatus(data.message || 'Runtime active'); return; }
      if (data.type === 'ready') {
        runtimeReady = true;
        appendLog('Blink initialized; requested guest launch follows.');
        if (runtimeLaunchRequested) launchGuest();
        return;
      }
      if (data.type === 'game-started') {
        supervisor?.gameStarted();
        $('#runtime-state').textContent = 'Guest started';
        setLaunchStatus('Cordial guest process started.');
        return;
      }
      if (data.type === 'game-exit') {
        supervisor?.gameExited(data.code ?? null);
        $('#runtime-state').textContent = 'Guest exited';
        setLaunchStatus(`Guest exited (${data.code ?? 'unknown status'}).`, data.code !== 0);
        if (config.close_on_leave === true && data.code === 0) void stopRuntime(true);
        return;
      }
      if (data.type === 'error') {
        appendLog(`ERROR: ${data.message}`);
        supervisor?.failed(data.message);
        $('#runtime-state').textContent = 'Startup failed';
        setLaunchStatus('Browser runtime startup failed. Open Logs or Browser Diagnostics for details.', true);
        runtimeLaunchRequested = false;
        return;
      }
      if (data.type === 'interrupt-batch') { try { host?.acceptWorkerInterruptBatch(data.data); } catch (error) { appendLog(`Rejected interrupt batch: ${error.message}`); } return; }
      if (data.type === 'host-response-ring') { try { host?.attachSharedResponseRing(data); } catch (error) { appendLog(`Host ring attachment failed: ${error.message}`); } return; }
      if (data.type === 'audio-shared-memory') { try { host?.attachAudioSharedMemory(data); } catch (error) { appendLog(`Audio ring attachment failed: ${error.message}`); } return; }
      if (data.type === 'cordial-host-request') appendLog('Guest requested a browser host operation.');
    };
    worker.onerror = event => {
      appendLog(`Worker error: ${event.message || 'unknown error'}`);
      supervisor?.failed(event.message || 'Blink worker error');
      setLaunchStatus('Blink worker failed.', true);
    };
    runtimeLaunchRequested = true;
    worker.postMessage({ type: 'start' });
  } catch (error) {
    appendLog(error?.stack || String(error));
    setLaunchStatus('Unable to start Blink.', true);
  }
}

async function launchGuest() {
  if (!worker || !runtimeReady) return;
  if (!importedBuild) {
    appendLog('No Roblox package has been imported. Use Install / Import Roblox Build… first.');
    setLaunchStatus('No Roblox build selected. Import an APK or XAPK first.', true);
    return;
  }
  runtimeLaunchRequested = false;
  setLaunchStatus('Staging profile, config and imported package into Blink…');
  worker.postMessage({
    type: 'launch-game',
    profile: activeProfile,
    build: importedBuild,
    config: structuredClone(config),
    pluginFlags: await pluginsUi.collectFlags().catch(() => ({})),
    xdgDataHome: '/home/cordial/.local/share',
    xdgConfigHome: '/home/cordial/.config'
  });
}

function createSupervisor(heartbeat) {
  const banner = $('#session-banner');
  const hide = () => { banner.hidden = true; };
  return new SessionSupervisor({
    heartbeat, autoRestart: config.auto_restart_after_crash ? 1 : 0,
    requestShutdown: () => { try { host?.requestRuntimeShutdown(); } catch {} },
    terminate: () => { try { host?.close(); } catch {} worker?.terminate(); },
    relaunch: () => { appendLog('Relaunching after a crash…'); void stopRuntime(false).then(() => startWorkerAndLaunch()); },
    onLifecycle: (event, payload) => { try { pluginLifecycle(event, payload); } catch {} },
    onState: (state, detail) => {
      const labels = { starting: 'Starting…', running: 'Running', frozen: 'Not responding', stopping: 'Stopping…', stopped: 'Stopped', exited: 'Game exited', crashed: 'Crashed', restarting: 'Restarting…' };
      $('#runtime-state').textContent = labels[state] || state;
      if (state === 'frozen') showBanner('warn', 'The game has stopped responding.', [['Keep waiting', hide], ['Force quit', () => { supervisor.forceStop(); void stopRuntime(true); }]]);
      else if (state === 'running') hide();
      else if (state === 'restarting') showBanner('warn', `The game crashed. Restarting in ${Math.round((detail.delayMs || 0) / 1000)} s…`, [['Cancel', () => { supervisor.forceStop(); void stopRuntime(true); }]]);
    },
    onReport: report => showCrashReport(report),
  });
}
function showBanner(kind, text, actions) {
  const banner = $('#session-banner'); banner.dataset.kind = kind; banner.hidden = false;
  banner.querySelector('.session-banner-text').textContent = text;
  const holder = banner.querySelector('.session-banner-actions'); holder.replaceChildren();
  for (const [label, handler] of actions) { const b = document.createElement('button'); b.type = 'button'; b.className = 'pill-button secondary-button'; b.textContent = label; b.addEventListener('click', handler); holder.append(b); }
}
function showCrashReport(report) {
  const kinds = { crash: 'The game crashed.', error: 'The runtime failed to start.', 'startup-stalled': 'The game stopped making progress while loading.' };
  const tail = report.tail.slice(-40).join('\n');
  showBanner('error', `${kinds[report.kind] || 'The game ended unexpectedly.'} ${report.message}`, [
    ['Copy log', () => { navigator.clipboard?.writeText(report.tail.join('\n')).then(() => toast('Last 200 log lines copied.')); }],
    ['Relaunch', () => { $('#session-banner').hidden = true; void stopRuntime(false).then(() => startWorkerAndLaunch()); }],
    ['Back to launcher', () => { $('#session-banner').hidden = true; void stopRuntime(true); }],
  ]);
  $('#runtime-log').textContent = tail || $('#runtime-log').textContent;
}

async function stopRuntime(returnToLauncher = true) {
  await leaveGameFocus();
  if (supervisor && ['starting', 'running', 'frozen'].includes(supervisor.state)) await supervisor.stop();
  supervisor?.teardown(); supervisor = null; $('#session-banner').hidden = true;
  pluginsUi.runtime.stopAll();
  if (host) {
    try { host.requestRuntimeShutdown(); } catch {}
    try { host.close(); } catch {}
  }
  worker?.terminate(); worker = null; host = null;
  const oldCanvas = $('#cordial-canvas');
  if (oldCanvas?.parentNode) { const freshCanvas = oldCanvas.cloneNode(false); oldCanvas.replaceWith(freshCanvas); }
  runtimeReady = false; runtimeLaunchRequested = false;
  if (returnToLauncher) showLauncher();
  setLaunchStatus('Runtime stopped.');
}

// Event wiring
$('#profile-trigger').addEventListener('click', () => {
  const popover = $('#profile-popover'); popover.hidden = !popover.hidden;
  $('#profile-trigger').setAttribute('aria-expanded', String(!popover.hidden));
});
document.addEventListener('click', event => {
  if (!event.target.closest('.profile-menu-wrap')) { $('#profile-popover').hidden = true; $('#profile-trigger').setAttribute('aria-expanded', 'false'); }
  if (!event.target.closest('.app-menu-wrap')) { $('#app-menu-popover').hidden = true; $('#app-menu-trigger').setAttribute('aria-expanded', 'false'); }
});
$('#new-profile').addEventListener('click', () => {
  $('#profile-name').value = ''; $('#profile-error').hidden = true;
  $('#profile-dialog-title').textContent = 'New Profile'; $('#profile-save').textContent = 'Create';
  $('#profile-dialog').showModal(); $('#profile-name').focus();
});
$('#profile-form').addEventListener('submit', async event => {
  event.preventDefault();
  try { await createProfile($('#profile-name').value.trim()); $('#profile-dialog').close(); }
  catch (error) { $('#profile-error').textContent = error.message; $('#profile-error').hidden = false; }
});
$('#delete-profile').addEventListener('click', () => void deleteProfile().catch(error => toast(error.message)));
$('#app-menu-trigger').addEventListener('click', () => {
  const popover = $('#app-menu-popover'); popover.hidden = !popover.hidden;
  $('#app-menu-trigger').setAttribute('aria-expanded', String(!popover.hidden));
});
$('#settings-open').addEventListener('click', () => { $('#app-menu-popover').hidden = true; openSettings(); });
$('#doctor-open').addEventListener('click', async () => { $('#app-menu-popover').hidden = true; await runDiagnostics(); $('#doctor-dialog').showModal(); });
$('#about-open').addEventListener('click', () => { $('#app-menu-popover').hidden = true; $('#about-dialog').showModal(); });
$('#about-close').addEventListener('click', () => $('#about-dialog').close());
$('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
$$('.settings-nav-item').forEach(button => button.addEventListener('click', () => selectSettingsPage(button.dataset.settingsPage)));
$$('[data-config]').forEach(control => control.addEventListener('change', async () => {
  const key = control.dataset.config;
  config[key] = control.type === 'checkbox' ? control.checked : control.value;
  if (key === 'appearance') applyTheme();
  try { await saveConfig(); toast(`${key.replaceAll('_',' ')} saved`); }
  catch (error) { toast(`Could not save settings: ${error.message}`); }
}));
$('#diagnostics-toggle').addEventListener('change', event => { diagnosticsEnabled = event.target.checked; });
$('#open-doctor-from-settings').addEventListener('click', async () => { await runDiagnostics(); $('#doctor-dialog').showModal(); });
$('#flags-editor').addEventListener('input', syncFlagHighlight);
$('#flags-editor').addEventListener('scroll', syncFlagHighlight);
$('#flags-apply').addEventListener('click', async () => {
  try {
    const parsed = validateFastFlags($('#flags-editor').value);
    await store.writeText(`${profileDir()}/flags.json`, `${JSON.stringify(parsed, null, 2)}\n`);
    $('#flags-status').textContent = 'Saved'; toast('FastFlags saved; they apply on the next launch.');
  } catch (error) { $('#flags-status').textContent = 'Invalid JSON'; toast(`FastFlags not saved: ${error.message}`); }
});
$('#flags-clear').addEventListener('click', () => { $('#flags-editor').value = '{}\n'; syncFlagHighlight(); $('#flags-status').textContent = 'Not saved'; });
$('#flags-import').addEventListener('click', () => $('#flags-picker').click());
$('#flags-picker').addEventListener('change', async event => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
  try { const text = await file.text(); JSON.parse(text); $('#flags-editor').value = text; syncFlagHighlight(); $('#flags-status').textContent = 'Imported; press Apply'; }
  catch (error) { toast(`Could not import JSON: ${error.message}`); }
});
$('#session-save').addEventListener('click', () => void saveSession().catch(error => toast(error.message)));
$('#stored-data-clear').addEventListener('click', () => void clearStoredData().catch(error => toast(error.message)));
$('#session-clear').addEventListener('click', () => void clearSession().catch(error => toast(error.message)));
$('#import-build').addEventListener('click', () => $('#build-picker').click());
$('#build-picker').addEventListener('change', async event => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
  try { await importBuild(file); } catch (error) { toast(`Import failed: ${error.message}`); }
});
$('#play-button').addEventListener('click', () => startWorkerAndLaunch());
$('#doctor-close').addEventListener('click', () => $('#doctor-dialog').close());
$('#doctor-refresh').addEventListener('click', () => void runDiagnostics());
$('#doctor-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(doctorReport); toast('Browser diagnostics copied.'); }
  catch { toast('Clipboard permission unavailable; select and copy the report is not supported in this view.'); }
});
$('#runtime-focus').addEventListener('click', () => { void activateGameFocus(); });
$('#runtime-logs-toggle').addEventListener('click', () => { $('#runtime-drawer').hidden = !$('#runtime-drawer').hidden; });
$('#runtime-drawer-close').addEventListener('click', () => { $('#runtime-drawer').hidden = true; });
$('#runtime-settings-toggle').addEventListener('click', () => openSettings('graphics'));
$('#runtime-return').addEventListener('click', () => void stopRuntime(true));
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) {
    try { navigator.keyboard?.unlock?.(); } catch {}
  }
});

async function boot() {
  try {
    config = await store.loadShellConfig(DEFAULTS);
    const names = await store.listProfiles();
    if (!names.length) await ensureProfile('default');
    activeProfile = validProfileName(config.profile) ? config.profile : 'default';
    await ensureProfile(activeProfile);
    config.profile = activeProfile;
    applyTheme();
    applyBranding();
    await saveConfig();
    await refreshProfiles();
    await loadProfileUi();
    await loadSelectedBuild();
    syncSettingsControls();
    $('#audio-rate').textContent = 'Not negotiated until the AudioContext opens';
    $('#microphone-state').textContent = 'Not active';
    $('#launch-status').textContent = 'Choose a profile, then launch Roblox.';
  } catch (error) {
    setLaunchStatus(`Browser storage initialization failed: ${error.message}`, true);
    toast('Persistent browser storage is not available. Open Browser Diagnostics for details.', 8000);
  }
}
void boot();

function applyBranding() {
  const today = new Date();
  const override = new URL(location.href).searchParams.get('brand')?.trim().toLowerCase();
  const frostbite = override === 'frostbite' || (override !== 'cordial' &&
    ((today.getMonth() === 11 && today.getDate() === 21) || (today.getMonth() === 3 && today.getDate() === 1)));
  const name = frostbite ? 'Frostbite' : 'Cordial';
  document.documentElement.dataset.brand = frostbite ? 'frostbite' : 'cordial';
  document.querySelectorAll('.brand-icon').forEach(icon => { icon.src = frostbite ? './assets/frostbite.svg' : './assets/cordial.svg'; });
  document.title = name;
  $$('.about-brand-name, .runtime-brand-name, .shell-brand-name').forEach(node => { node.textContent = name; });
}
