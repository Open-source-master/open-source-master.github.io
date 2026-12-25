// Runs each enabled plugin in its own sandbox worker and supervises it:
// crash restart with backoff, unresponsive-worker kill, hot reconcile when grants
// or enablement change (ADR-038), clean teardown with the game session.

export const RESTART_WINDOW_MS = 60_000, MAX_RESTARTS = 3, PING_TIMEOUT_MS = 5_000;

export class PluginRuntime {
  constructor({ registry, broker, store, createWorker = url => new Worker(url), workerUrl = new URL('./plugin-sandbox-worker.js', import.meta.url).href,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = handle => clearTimeout(handle), now = () => Date.now(), onChange = () => {} }) {
    Object.assign(this, { registry, broker, store, createWorker, workerUrl, setTimer, clearTimer, now, onChange });
    this.running = new Map();  // id -> { worker, plugin, capsKey, lastPing, watchdog }
    this.state = new Map();    // id -> { state, restarts:number[], error }
    this.profile = null;
    broker.push = (id, line) => this.deliver(id, line);
  }
  setState(id, patch) { this.state.set(id, { ...(this.state.get(id) || { state: 'stopped', restarts: [] }), ...patch }); this.onChange(id); }
  status(id) { return this.state.get(id)?.state || 'stopped'; }
  statusDetail(id) { const s = this.state.get(id); return s ? { state: s.state, error: s.error || null, restarts: s.restarts.length } : { state: 'stopped', error: null, restarts: 0 }; }

  async startProfile(profile) {
    this.profile = profile;
    await this.reconcile();
  }

  /** Start/stop/restart exactly the plugins whose desired state changed. */
  async reconcile() {
    if (!this.profile) return;
    const profile = this.profile;
    const desired = new Map();
    for (const plugin of await this.registry.list()) {
      if (!plugin.valid) { this.setState(plugin.id, { state: 'invalid', error: plugin.error }); continue; }
      if (!(await this.registry.isEnabled(profile, plugin.id))) continue;
      if (!plugin.runnable) { this.setState(plugin.id, { state: 'unsupported', error: `Entry ${plugin.manifest.entry} is TypeScript; the browser runtime needs a JavaScript entry (.js/.mjs).` }); continue; }
      const caps = await this.registry.effectiveCapabilities(profile, plugin.manifest);
      desired.set(plugin.id, { plugin, caps });
    }
    for (const id of [...this.running.keys()]) {
      const want = desired.get(id); const have = this.running.get(id);
      if (!want || have.capsKey !== [...want.caps].sort().join(',')) this.stop(id, want ? 'restarting' : 'stopped');
    }
    for (const [id, { plugin, caps }] of desired) {
      if (this.running.has(id) || this.status(id) === 'crashed') continue;
      // A plugin that ran to completion stays finished until its permissions change.
      const info = this.state.get(id);
      if (info?.state === 'finished' && info.capsKey === [...caps].sort().join(',')) continue;
      await this.launch(plugin, caps);
    }
    for (const id of [...this.state.keys()]) if (!desired.has(id) && !this.running.has(id) && !['invalid', 'unsupported', 'finished'].includes(this.status(id))) this.setState(id, { state: 'stopped' });
  }

  async launch(plugin, caps) {
    const id = plugin.id;
    let source;
    try { source = await this.registry.readEntrySource(plugin); }
    catch (error) { this.setState(id, { state: 'crashed', error: `cannot read entry: ${error.message}` }); return; }
    const worker = this.createWorker(this.workerUrl);
    const entry = { worker, plugin: { id, capabilities: new Set(caps), manifest: plugin.manifest }, capsKey: [...caps].sort().join(','), lastPing: this.now(), watchdog: null };
    this.running.set(id, entry);
    this.setState(id, { state: 'running', error: null });
    worker.onmessage = async (event) => {
      const m = event.data; if (!m || typeof m !== 'object') return;
      if (m.type === 'ping' || m.type === 'ready') entry.lastPing = this.now();
      else if (m.type === 'rpc') {
        const response = await this.broker.handle(entry.plugin, m.request);
        if (this.running.get(id) === entry) worker.postMessage({ type: 'line', line: JSON.stringify(response) });
      } else if (m.type === 'exit') this.ended(id, entry, m.code === 0 ? null : (m.error || `exited with ${m.code}`));
      else if (m.type === 'fatal') this.ended(id, entry, m.message);
    };
    worker.onerror = (event) => this.ended(id, entry, event?.message || 'worker error');
    const check = () => {
      if (this.running.get(id) !== entry) return;
      if (this.now() - entry.lastPing > PING_TIMEOUT_MS) { this.ended(id, entry, 'unresponsive (no heartbeat for 5 s)'); return; }
      entry.watchdog = this.setTimer(check, 1000);
    };
    entry.watchdog = this.setTimer(check, 1000);
    worker.postMessage({ type: 'init', id, source });
  }

  ended(id, entry, error) {
    if (this.running.get(id) !== entry) return;
    this.teardown(id, entry);
    if (!error) { this.setState(id, { state: 'finished', error: null, capsKey: entry.capsKey }); return; }
    const t = this.now(); const s = this.state.get(id) || { restarts: [] };
    const restarts = [...s.restarts.filter(x => t - x < RESTART_WINDOW_MS), t];
    if (restarts.length > MAX_RESTARTS) { this.setState(id, { state: 'crashed', error, restarts }); return; }
    this.setState(id, { state: 'restarting', error, restarts });
    this.setTimer(() => { if (!this.running.has(id) && this.status(id) === 'restarting') return this.reconcile(); }, 1000 * 2 ** (restarts.length - 1));
  }
  teardown(id, entry) {
    this.clearTimer(entry.watchdog);
    try { entry.worker.terminate(); } catch {}
    this.running.delete(id); this.broker.forget(id);
  }
  stop(id, next = 'stopped') { const entry = this.running.get(id); if (entry) { this.teardown(id, entry); this.setState(id, { state: next }); } }
  stopAll() { for (const id of [...this.running.keys()]) this.stop(id); }
  deliver(id, line) { const entry = this.running.get(id); if (entry) entry.worker.postMessage({ type: 'line', line: JSON.stringify(line) }); }
}
