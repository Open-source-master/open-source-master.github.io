import test from 'node:test';
import assert from 'node:assert/strict';
import { QuickLogin, popupSignIn, normalizeRelay, looksLikeRobloxCookie, LoginError } from './roblox-login.js';

const COOKIE = '_|WARNING:-DO-NOT-SHARE-THIS.--Sharing-this-will-allow-someone-to-log-in-as-you-and-to-steal-your-ROBUX-and-items.|_' + 'A'.repeat(200);
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const script = (...replies) => { const calls = []; const queue = [...replies]; const fetchImpl = async (url, init) => { calls.push([url, init]); const r = queue.shift(); if (r instanceof Error) throw r; return r; }; return { fetchImpl, calls }; };

test('relay addresses must be https (http only for localhost) and plain', () => {
  assert.equal(normalizeRelay('https://login.example.com/'), 'https://login.example.com');
  assert.equal(normalizeRelay('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const bad of ['', 'login.example.com', 'http://login.example.com', 'ftp://x', 'https://u:p@x.com', 'https://x.com/?a=1', 'https://x.com/#f']) assert.throws(() => normalizeRelay(bad), LoginError, bad);
});
test('cookie validation reuses the vault rules and requires the Roblox warning prefix', () => {
  assert.equal(looksLikeRobloxCookie(COOKIE), true);
  for (const bad of ['', 'abc', COOKIE.replace('_|WARNING', 'x|WARNING'), COOKIE + ';evil', COOKIE + ' with space', COOKIE.slice(0, 50), 5, null]) assert.equal(looksLikeRobloxCookie(bad), false);
});
test('quick login: create, wait through Created/Linked, receive the cookie once', async () => {
  const { fetchImpl, calls } = script(json({ session: 'S'.repeat(32), code: 'abc123', expires_in: 300 }), json({ status: 'Created' }), json({ status: 'Linked' }), json({ status: 'Done', cookie: COOKIE }));
  const sleeps = []; const q = new QuickLogin({ relay: 'https://r.example', fetchImpl, sleep: async ms => sleeps.push(ms), now: () => 0 });
  const { code, expiresAt } = await q.start(); assert.equal(code, 'ABC123'); assert.equal(expiresAt, 300_000);
  const seen = []; assert.equal(await q.wait({ expiresAt, onStatus: s => seen.push(s) }), COOKIE);
  assert.deepEqual(seen, ['Created', 'Linked', 'Done']); assert.deepEqual(sleeps, [2000, 2000]);
  assert.match(calls[1][0], /^https:\/\/r\.example\/quick\/status\?session=S{32}$/);
  assert.deepEqual([calls[0][1].credentials, calls[0][1].referrerPolicy, calls[0][1].cache], ['omit', 'no-referrer', 'no-store']);
});
test('quick login rejects malformed relay replies', async () => {
  for (const bad of [{ session: 'short', code: 'ABC123' }, { session: 'S'.repeat(32), code: 'ABC12' }, { session: 'S'.repeat(32), code: '<b>1234' }, {}]) {
    const q = new QuickLogin({ relay: 'https://r.example', fetchImpl: script(json(bad)).fetchImpl }); await assert.rejects(() => q.start(), e => e.code === 'relay-error');
  }
  const q = new QuickLogin({ relay: 'https://r.example', fetchImpl: script(json({ session: 'S'.repeat(32), code: 'ABC123' }), json({ status: 'Done', cookie: 'not-a-cookie' })).fetchImpl, sleep: async () => {} });
  const { expiresAt } = await q.start(); await assert.rejects(() => q.wait({ expiresAt }), e => e.code === 'relay-error');
});
test('quick login: expiry, roblox-side cancel, network failure and user cancel are distinct outcomes', async () => {
  const mk = (...r) => new QuickLogin({ relay: 'https://r.example', fetchImpl: script(json({ session: 'S'.repeat(32), code: 'ABC123', expires_in: 60 }), ...r).fetchImpl, sleep: async () => {}, now: (() => { let t = 0; return () => t; })() });
  let q = mk(json({ status: 'Cancelled' })); let { expiresAt } = await q.start(); await assert.rejects(() => q.wait({ expiresAt }), e => e.code === 'cancelled');
  q = mk(json({ status: 'Expired' })); ({ expiresAt } = await q.start()); await assert.rejects(() => q.wait({ expiresAt }), e => e.code === 'expired');
  q = mk(new TypeError('offline')); ({ expiresAt } = await q.start()); await assert.rejects(() => q.wait({ expiresAt }), e => e.code === 'network');
  q = mk(json({}, 500)); ({ expiresAt } = await q.start()); await assert.rejects(() => q.wait({ expiresAt }), e => e.code === 'relay-error');
  let t = 0; q = new QuickLogin({ relay: 'https://r.example', fetchImpl: script(json({ session: 'S'.repeat(32), code: 'ABC123', expires_in: 60 }), json({ status: 'Created' })).fetchImpl, sleep: async () => { t += 61_000; }, now: () => t });
  ({ expiresAt } = await q.start()); await assert.rejects(() => q.wait({ expiresAt }), e => e.code === 'expired');
});
test('cancel tells the relay and ends the wait loop', async () => {
  const { fetchImpl, calls } = script(json({ session: 'S'.repeat(32), code: 'ABC123' }), json({ cancelled: true }));
  const q = new QuickLogin({ relay: 'https://r.example', fetchImpl }); await q.start(); await q.cancel();
  assert.equal(calls[1][0], 'https://r.example/quick/cancel'); assert.equal(calls[1][1].method, 'POST'); assert.equal(q.session, null);
});

const popupRig = () => {
  const listeners = []; const popup = { closed: false, close() { this.closed = true; } }; const opened = [];
  const timers = []; 
  return { popup, opened, listeners, timers, args: { relay: 'https://r.example', origin: 'https://app.example', open: (...a) => { opened.push(a); return popup; },
    addListener: (t, f) => listeners.push(f), removeListener: (t, f) => listeners.splice(listeners.indexOf(f), 1), setTimer: (f, ms) => { timers.push([f, ms]); return timers.length; }, clearTimer: () => {} } };
};
test('popup: accepts only the relay origin AND the popup window, then returns the cookie and closes', async () => {
  const r = popupRig(); const p = popupSignIn(r.args);
  assert.equal(r.opened[0][0], 'https://r.example/popup?origin=https%3A%2F%2Fapp.example');
  const send = (event) => r.listeners.slice().forEach(f => f(event));
  send({ origin: 'https://evil.example', source: r.popup, data: { type: 'cordial-login', cookie: 'stolen' } });
  send({ origin: 'https://r.example', source: {}, data: { type: 'cordial-login', cookie: 'stolen' } });
  send({ origin: 'https://r.example', source: r.popup, data: { type: 'other' } });
  assert.equal(r.listeners.length, 1, 'still waiting after every ignored message');
  send({ origin: 'https://r.example', source: r.popup, data: { type: 'cordial-login', cookie: COOKIE } });
  assert.equal(await p, COOKIE); assert.equal(r.popup.closed, true); assert.equal(r.listeners.length, 0);
});
test('popup: relay errors, bad cookies, blocked popups and timeouts all reject cleanly', async () => {
  let r = popupRig(); let p = popupSignIn(r.args); r.listeners[0]({ origin: 'https://r.example', source: r.popup, data: { type: 'cordial-login', error: 'Expired' } }); await assert.rejects(p, e => e.code === 'failed');
  r = popupRig(); p = popupSignIn(r.args); r.listeners[0]({ origin: 'https://r.example', source: r.popup, data: { type: 'cordial-login', cookie: 'nope' } }); await assert.rejects(p, e => e.code === 'relay-error');
  r = popupRig(); await assert.rejects(popupSignIn({ ...r.args, open: () => null }), e => e.code === 'blocked');
  r = popupRig(); p = popupSignIn(r.args); r.timers[0][0](); await assert.rejects(p, e => e.code === 'timeout'); assert.equal(r.popup.closed, true);
});
