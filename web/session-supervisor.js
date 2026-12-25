// Browser counterpart of `cordial-session` (the native per-game supervisor).
//
// Same responsibilities, same numbers where the native crate fixes them:
//   * one game per session, runtime child owned for its whole life,
//   * graceful stop first, forced kill after STOP_GRACE_MS (5 s),
//   * the last TAIL_LINES (200) lines of output kept for crash reports,
//   * core lifecycle events (client.launch / client.ready / client.shutdown)
//     delivered to the plugin host,
// plus what a browser needs:
//   * crash recovery: any unexpected end is classified, reported with the log tail,
//     the surface and storage are released, and (opt-in) the game is relaunched
//     with exponential backoff,
//   * freeze detection: the engine bumps a SharedArrayBuffer counter every frame
//     and on every host call; a stalled counter after the first frame means the
//     engine is hung, which the main thread can see even though the worker is
//     blocked inside Blink.

export const STOP_GRACE_MS = 5_000;
export const TAIL_LINES = 200;
export const FREEZE_MS = 30_000;       // no frame/host call this long after the first frame
export const STARTUP_STALL_MS = 240_000; // loading may be quiet, but not forever
export const MAX_AUTO_RESTARTS = 2;
export const HEARTBEAT_WORDS = 4;       // [0] counter, [1] first-frame flag

export class SessionSupervisor {
  constructor({ heartbeat = null, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = handle => clearTimeout(handle),
    setInterval_ = (fn, ms) => setInterval(fn, ms), clearInterval_ = handle => clearInterval(handle),
    freezeMs = FREEZE_MS, startupStallMs = STARTUP_STALL_MS, stopGraceMs = STOP_GRACE_MS, autoRestart = 0,
    requestShutdown = () => {}, terminate = () => {}, relaunch = () => {}, onState = () => {}, onLifecycle = () => {}, onReport = () => {} } = {}) {
    Object.assign(this, { heartbeat, now, setTimer, clearTimer, setInterval_, clearInterval_, freezeMs, startupStallMs, stopGraceMs, autoRestart, requestShutdown, terminate, relaunch, onState, onLifecycle, onReport });
    this.state = 'idle'; this.tail = []; this.restarts = 0; this.report = null;
    this.lastCounter = 0; this.lastBeat = 0; this.startedAt = 0; this.sampler = null; this.stopTimer = null; this.stopping = false;
  }

  setState(state, detail = {}) { this.state = state; this.onState(state, detail); }

  /** Remember a log line for the crash report (bounded, as in cordial-session). */
  note(line) { this.tail.push(String(line)); if (this.tail.length > TAIL_LINES) this.tail.splice(0, this.tail.length - TAIL_LINES); }

  /** A new Blink worker was created and is loading. */
  begin() {
    this.stopping = false; this.report = null; this.startedAt = this.now(); this.lastBeat = this.now(); this.lastCounter = this.heartbeat ? Atomics.load(this.heartbeat, 0) : 0;
    if (this.heartbeat) { Atomics.store(this.heartbeat, 0, 0); Atomics.store(this.heartbeat, 1, 0); this.lastCounter = 0; }
    this.setState('starting');
    this.onLifecycle('client.launch', {});
    this.clearInterval_(this.sampler); this.sampler = this.setInterval_(() => this.sample(), 1000);
  }
  gameStarted() { if (this.state === 'starting') { this.setState('running'); this.onLifecycle('client.ready', {}); } }

  sample() {
    if (!['starting', 'running', 'frozen'].includes(this.state) || this.stopping) return;
    const t = this.now();
    if (this.heartbeat) {
      const counter = Atomics.load(this.heartbeat, 0);
      if (counter !== this.lastCounter) {
        this.lastCounter = counter; this.lastBeat = t;
        if (this.state === 'frozen') { this.setState('running'); }
      }
    }
    const rendering = this.heartbeat && Atomics.load(this.heartbeat, 1) === 1;
    const quiet = t - this.lastBeat;
    if (this.state !== 'frozen' && rendering && quiet >= this.freezeMs) this.setState('frozen', { quietMs: quiet });
    else if (this.state === 'starting' && !rendering && t - this.startedAt >= this.startupStallMs && quiet >= this.startupStallMs) this.fail('startup-stalled', `The engine produced no output for ${Math.round(quiet / 1000)} s while loading.`);
  }

  /** The game process exited by itself. */
  gameExited(code) {
    if (this.stopping) {
      // The guest ended while we were asking it to: that is the graceful path.
      if (this.stopResolver) { const resolve = this.stopResolver; this.stopResolver = null; return resolve('graceful'); }
      return this.finish('stopped', code);
    }
    if (code === 0) return this.finish('exited', code);
    this.fail('crash', `The game exited unexpectedly (status ${code ?? 'unknown'}).`, code);
  }
  /** The runtime could not start or the worker died. */
  failed(message) { if (!this.stopping) this.fail('error', message); }

  fail(kind, message, code = null) {
    if (['crashed', 'idle', 'stopped', 'exited'].includes(this.state)) return;
    this.report = { kind, message, code, at: new Date(this.now()).toISOString(), tail: [...this.tail], restarts: this.restarts };
    this.teardown();
    this.onLifecycle('client.shutdown', { crashed: true, kind });
    this.onReport(this.report);
    if (this.autoRestart > 0 && this.restarts < Math.min(this.autoRestart, MAX_AUTO_RESTARTS) && kind !== 'startup-stalled') {
      this.restarts += 1; const delay = 1000 * 2 ** (this.restarts - 1);
      this.setState('restarting', { delayMs: delay, report: this.report });
      this.setTimer(() => { if (this.state === 'restarting') this.relaunch(); }, delay);
    } else this.setState('crashed', { report: this.report });
  }

  finish(state, code) { this.teardown(); this.onLifecycle('client.shutdown', { code }); this.setState(state, { code }); }

  /** Graceful stop: ask, wait up to the grace period, then kill. Resolves when torn down. */
  stop() {
    if (['idle', 'stopped', 'exited', 'crashed'].includes(this.state)) { this.teardown(); return Promise.resolve('already-stopped'); }
    this.stopping = true; this.setState('stopping');
    return new Promise(resolve => {
      const done = (how) => { this.clearTimer(this.stopTimer); this.finish('stopped', null); resolve(how); };
      this.stopResolver = done;
      try { this.requestShutdown(); } catch {}
      this.stopTimer = this.setTimer(() => { this.note(`Graceful stop timed out after ${this.stopGraceMs} ms; terminating.`); done('forced'); }, this.stopGraceMs);
    });
  }
  /** The guest acknowledged shutdown. */
  shutdownAcknowledged() { if (this.stopping && this.stopResolver) { const r = this.stopResolver; this.stopResolver = null; r('graceful'); } }
  forceStop() { this.stopping = true; this.setState('stopping'); this.finish('stopped', null); }

  teardown() {
    this.clearInterval_(this.sampler); this.sampler = null; this.clearTimer(this.stopTimer);
    try { this.terminate(); } catch {}
  }
  reset() { this.restarts = 0; this.tail = []; this.report = null; this.setState('idle'); }
}
