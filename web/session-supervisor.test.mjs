import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionSupervisor, TAIL_LINES, STOP_GRACE_MS, FREEZE_MS } from './session-supervisor.js';

const rig = (options = {}) => {
  const t = { now: 0, timers: [] }; const events = []; const lifecycle = []; const reports = []; let terminated = 0, shutdownRequests = 0, relaunches = 0;
  const heartbeat = new Int32Array(new SharedArrayBuffer(16));
  const sup = new SessionSupervisor({
    heartbeat, now: () => t.now,
    setTimer: (fn, ms) => { const h = { fn, at: t.now + ms, kind: 'timeout' }; t.timers.push(h); return h; }, clearTimer: h => { if (h) h.cancelled = true; },
    setInterval_: (fn, ms) => { const h = { fn, every: ms, at: t.now + ms, kind: 'interval' }; t.timers.push(h); return h; }, clearInterval_: h => { if (h) h.cancelled = true; },
    requestShutdown: () => { shutdownRequests += 1; }, terminate: () => { terminated += 1; }, relaunch: () => { relaunches += 1; },
    onState: (s, d) => events.push(s), onLifecycle: (e) => lifecycle.push(e), onReport: r => reports.push(r), ...options,
  });
  const advance = (ms) => { const end = t.now + ms; while (true) {
    const next = t.timers.filter(h => !h.cancelled && h.at <= end).sort((a, b) => a.at - b.at)[0]; if (!next) break;
    t.now = next.at; if (next.kind === 'interval') next.at += next.every; else next.cancelled = true; next.fn(); }
    t.now = end; };
  return { sup, t, events, lifecycle, reports, heartbeat, advance, counts: () => ({ terminated, shutdownRequests, relaunches }) };
};
const frame = (r) => { Atomics.add(r.heartbeat, 0, 1); Atomics.store(r.heartbeat, 1, 1); };

test('lifecycle: launch -> ready -> clean exit, with core events in order', () => {
  const r = rig(); r.sup.begin(); r.sup.gameStarted(); r.sup.gameExited(0);
  assert.deepEqual(r.events, ['starting', 'running', 'exited']); assert.deepEqual(r.lifecycle, ['client.launch', 'client.ready', 'client.shutdown']);
  assert.equal(r.counts().terminated, 1);
});
test('the output tail is bounded to 200 lines', () => {
  const r = rig(); for (let i = 0; i < 500; i += 1) r.sup.note(`line ${i}`);
  assert.equal(r.sup.tail.length, TAIL_LINES); assert.equal(r.sup.tail[0], 'line 300'); assert.equal(r.sup.tail.at(-1), 'line 499');
});
test('graceful stop: acknowledged shutdown does not terminate early', async () => {
  const r = rig(); r.sup.begin(); r.sup.gameStarted();
  const done = r.sup.stop(); assert.equal(r.counts().shutdownRequests, 1); r.advance(1000); r.sup.shutdownAcknowledged();
  assert.equal(await done, 'graceful'); assert.equal(r.sup.state, 'stopped');
});
test('a stop the guest ignores is forced after exactly the 5 s grace period', async () => {
  const r = rig(); r.sup.begin(); r.sup.gameStarted(); const done = r.sup.stop();
  r.advance(STOP_GRACE_MS - 1); assert.equal(r.sup.state, 'stopping'); r.advance(1);
  assert.equal(await done, 'forced'); assert.ok(r.sup.tail.some(l => /timed out/.test(l)));
});
test('crash recovery: a non-zero exit produces a report with the log tail and releases the runtime', () => {
  const r = rig(); r.sup.begin(); r.sup.note('SIGSEGV in libroblox.so'); r.sup.gameStarted(); r.sup.gameExited(139);
  assert.equal(r.sup.state, 'crashed'); assert.equal(r.reports[0].kind, 'crash'); assert.equal(r.reports[0].code, 139); assert.deepEqual(r.reports[0].tail, ['SIGSEGV in libroblox.so']);
  assert.equal(r.counts().terminated, 1); assert.equal(r.counts().relaunches, 0, 'no automatic relaunch by default');
});
test('opt-in auto restart uses exponential backoff and stops after the limit', () => {
  const r = rig({ autoRestart: 2 });
  r.sup.begin(); r.sup.gameStarted(); r.sup.gameExited(1); assert.equal(r.sup.state, 'restarting'); r.advance(999); assert.equal(r.counts().relaunches, 0); r.advance(1); assert.equal(r.counts().relaunches, 1);
  r.sup.begin(); r.sup.gameStarted(); r.sup.gameExited(1); r.advance(2000); assert.equal(r.counts().relaunches, 2);
  r.sup.begin(); r.sup.gameStarted(); r.sup.gameExited(1); assert.equal(r.sup.state, 'crashed', 'third crash is final');
});
test('a user-requested stop is never reported as a crash', async () => {
  const r = rig({ autoRestart: 2 }); r.sup.begin(); r.sup.gameStarted(); const done = r.sup.stop(); r.sup.gameExited(137); await done;
  assert.equal(r.reports.length, 0); assert.equal(r.sup.state, 'stopped');
});
test('freeze detection: quiet only counts after the first frame, and recovers when frames resume', () => {
  const r = rig(); r.sup.begin(); r.sup.gameStarted();
  r.advance(FREEZE_MS * 2); assert.equal(r.sup.state, 'running', 'no frame yet: loading is not a freeze');
  frame(r); r.advance(1000); assert.equal(r.sup.state, 'running');
  r.advance(FREEZE_MS); assert.equal(r.sup.state, 'frozen');
  frame(r); r.advance(1000); assert.equal(r.sup.state, 'running', 'frames resumed');
});
test('startup stall: a long silent load eventually fails with its own error kind and is never auto-restarted', () => {
  const r = rig({ autoRestart: 2, startupStallMs: 60_000 }); r.sup.begin(); r.advance(61_000);
  assert.equal(r.sup.state, 'crashed'); assert.equal(r.reports[0].kind, 'startup-stalled'); assert.equal(r.counts().relaunches, 0);
});
test('a worker error before the game starts is a failed start', () => {
  const r = rig(); r.sup.begin(); r.sup.failed('wasm validation error'); assert.equal(r.reports[0].kind, 'error'); assert.equal(r.sup.state, 'crashed');
});
test('forceStop (the Force quit button on a frozen game) tears down immediately', () => {
  const r = rig(); r.sup.begin(); r.sup.gameStarted(); frame(r); r.advance(FREEZE_MS + 2000); assert.equal(r.sup.state, 'frozen');
  r.sup.forceStop(); assert.equal(r.sup.state, 'stopped'); assert.equal(r.counts().terminated, 1);
});
