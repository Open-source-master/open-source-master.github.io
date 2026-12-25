// Visual Roblox sign-in (Quick Login) for the browser launcher.
//
// Why a relay: .ROBLOSECURITY is an HttpOnly cookie set by auth.roblox.com, and
// Roblox's auth endpoints do not accept cross-origin requests from arbitrary
// pages, so a static web page can neither request nor read it. The relay
// (tools/login-relay/relay.py, run by the user) performs the three Quick Login
// calls server-side and hands the finished cookie to this page over HTTPS.
//
// Flow, as the user sees it:
//   1. "Sign in with Roblox" shows a 6-character code.
//   2. "Open Roblox" opens https://www.roblox.com/crossdevicelogin/ConfirmCode in
//      a popup (window.open) where the code is entered and approved on any device
//      that is already signed in.
//   3. The page polls the relay; on approval the cookie arrives and is saved into
//      the encrypted OPFS/IndexedDB vault exactly like a pasted cookie.
// The popup alternative (`popupSignIn`) lets the relay's own page drive the same
// flow and postMessage the cookie back; origin and source are checked strictly.

import { normalizeRobloxCookie } from './session-vault.js';

export const CONFIRM_CODE_URL = 'https://www.roblox.com/crossdevicelogin/ConfirmCode';
export const POLL_MS = 2000;
export class LoginError extends Error { constructor(code, message) { super(message); this.name = 'LoginError'; this.code = code; } }

export function normalizeRelay(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new LoginError('relay', 'Enter the relay address, for example https://login.example.com.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new LoginError('relay', 'The relay must use https (plain http is only accepted for localhost).');
  if (url.username || url.password || url.search || url.hash) throw new LoginError('relay', 'The relay address must not contain credentials, a query or a fragment.');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function looksLikeRobloxCookie(value) {
  if (typeof value !== 'string' || value.length < 120 || !value.startsWith('_|WARNING:-DO-NOT-SHARE-THIS')) return false;
  try { return normalizeRobloxCookie(value) === value; } catch { return false; }   // same cookie-octet rules as a pasted cookie
}

export class QuickLogin {
  constructor({ relay, fetchImpl = (...a) => fetch(...a), sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now(), pollMs = POLL_MS }) {
    this.relay = normalizeRelay(relay); this.fetch = fetchImpl; this.sleep = sleep; this.now = now; this.pollMs = pollMs;
    this.session = null; this.cancelled = false;
  }
  async call(path, init) {
    let response;
    try { response = await this.fetch(`${this.relay}${path}`, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', ...init }); }
    catch { throw new LoginError('network', 'The login relay is unreachable.'); }
    if (!response.ok) throw new LoginError('relay-error', `The login relay answered ${response.status}.`);
    try { return await response.json(); } catch { throw new LoginError('relay-error', 'The login relay sent an unreadable reply.'); }
  }
  /** Ask the relay for a code. Returns { code, expiresAt }. */
  async start() {
    const r = await this.call('/quick/create', { method: 'POST' });
    if (typeof r.session !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(r.session) || typeof r.code !== 'string' || !/^[A-Za-z0-9]{6}$/.test(r.code)) throw new LoginError('relay-error', 'The relay returned an invalid code.');
    this.session = r.session; this.cancelled = false;
    const ttl = Number.isFinite(r.expires_in) ? Math.min(Math.max(r.expires_in, 10), 900) : 300;
    return { code: r.code.toUpperCase(), expiresAt: this.now() + ttl * 1000 };
  }
  /** Poll until approved. Resolves with the cookie; rejects on expiry/cancel/errors. onStatus(status) is informational. */
  async wait({ expiresAt, onStatus = () => {} }) {
    if (!this.session) throw new LoginError('state', 'Call start() first.');
    while (!this.cancelled) {
      if (this.now() >= expiresAt) throw new LoginError('expired', 'The code expired. Start again.');
      const r = await this.call(`/quick/status?session=${encodeURIComponent(this.session)}`);
      onStatus(r.status);
      if (r.status === 'Done') {
        if (!looksLikeRobloxCookie(r.cookie)) throw new LoginError('relay-error', 'The relay did not return a Roblox session cookie.');
        this.session = null; return r.cookie;
      }
      if (['Cancelled', 'Expired', 'Failed'].includes(r.status)) throw new LoginError(r.status.toLowerCase(), r.status === 'Cancelled' ? 'Sign-in was cancelled on Roblox.' : r.status === 'Expired' ? 'The code expired. Start again.' : (r.message || 'Sign-in failed.'));
      await this.sleep(this.pollMs);
    }
    throw new LoginError('cancelled', 'Sign-in was cancelled.');
  }
  async cancel() { this.cancelled = true; if (this.session) { const s = this.session; this.session = null; try { await this.call('/quick/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: s }) }); } catch {} } }
}

/** Popup flow: the relay's page runs the flow and posts { type:'cordial-login', cookie }. */
export function popupSignIn({ relay, open = (...a) => window.open(...a), addListener = (...a) => window.addEventListener(...a), removeListener = (...a) => window.removeEventListener(...a), origin = location.origin, timeoutMs = 10 * 60_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const base = normalizeRelay(relay); const relayOrigin = new URL(base).origin;
  return new Promise((resolve, reject) => {
    const popup = open(`${base}/popup?origin=${encodeURIComponent(origin)}`, 'cordial-login', 'popup,width=520,height=720,noopener=no');
    if (!popup) { reject(new LoginError('blocked', 'The browser blocked the sign-in popup. Allow popups for this page and try again.')); return; }
    let timer;
    const done = (fn, value) => { clearTimer(timer); removeListener('message', onMessage); try { popup.close(); } catch {} fn(value); };
    const onMessage = event => {
      if (event.origin !== relayOrigin || event.source !== popup) return;     // ignore everything else
      const data = event.data;
      if (!data || data.type !== 'cordial-login') return;
      if (data.error) return done(reject, new LoginError('failed', String(data.error).slice(0, 200)));
      if (!looksLikeRobloxCookie(data.cookie)) return done(reject, new LoginError('relay-error', 'The popup did not return a Roblox session cookie.'));
      done(resolve, data.cookie);
    };
    addListener('message', onMessage);
    timer = setTimer(() => done(reject, new LoginError('timeout', 'Sign-in timed out.')), timeoutMs);
  });
}
