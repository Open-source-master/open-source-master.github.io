/* Cordial plugin sandbox (ADR-008 in the browser).
 *
 * One dedicated Web Worker per plugin. The worker has no DOM, no OPFS handle of
 * its own and -- after hardening below -- no network, storage or nested-worker
 * APIs. Everything a plugin can reach arrives as newline-delimited JSON on a
 * Deno-compatible `Deno.stdin`, and everything it does leaves as JSON on
 * `Deno.stdout`; the main thread's broker checks the capability on every call.
 *
 * Defence in depth: this file is served with
 *   Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'none'
 * (run-dev-server.py does that), which also stops dynamic import() and fetch from
 * reaching the network. A static host that cannot set the header still gets the
 * global hardening, but should add the header.
 */
'use strict';
(() => {
  const post = self.postMessage.bind(self);
  const listen = self.addEventListener.bind(self);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const NativeReadableStream = ReadableStream;
  const indirectEval = eval;

  let stdinController;
  const stdin = new NativeReadableStream({ start(controller) { stdinController = controller; } });
  let pending = '';
  const MAX_LINE = 1024 * 1024;
  const Deno = Object.freeze({
    args: Object.freeze([]),
    build: Object.freeze({ os: 'browser', arch: 'wasm' }),
    env: Object.freeze({ get: () => undefined, has: () => false, toObject: () => ({}) }),
    stdin: Object.freeze({ readable: stdin }),
    stdout: Object.freeze({
      write(bytes) {
        pending += decoder.decode(bytes, { stream: true });
        let i;
        while ((i = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, i); pending = pending.slice(i + 1);
          if (!line.trim()) continue;
          let request; try { request = JSON.parse(line); } catch { continue; }
          post({ type: 'rpc', request });
        }
        if (pending.length > MAX_LINE) { post({ type: 'fatal', message: 'output line too long' }); self.close(); }
        return Promise.resolve(bytes.length);
      },
    }),
    exit(code = 0) { post({ type: 'exit', code }); self.close(); },
  });

  function harden() {
    const blocked = ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'importScripts', 'Worker', 'SharedWorker',
      'BroadcastChannel', 'indexedDB', 'IDBFactory', 'caches', 'CacheStorage', 'FileReaderSync', 'postMessage', 'onmessage', 'eval',
      'FileSystemHandle', 'FileSystemFileHandle', 'FileSystemDirectoryHandle', 'StorageManager', 'WebAssembly'];
    const chain = []; for (let o = self; o; o = Object.getPrototypeOf(o)) { chain.push(o); if (o === Object.prototype) break; }
    for (const name of blocked) for (const object of chain) {
      if (!Object.prototype.hasOwnProperty.call(object, name)) continue;
      try { Object.defineProperty(object, name, { value: undefined, writable: false, configurable: false }); } catch { try { delete object[name]; } catch {} }
    }
    // navigator.storage would hand out the whole origin-private file system.
    const nav = { userAgent: 'cordial-plugin-sandbox', language: 'en', hardwareConcurrency: 1, onLine: false };
    try { Object.defineProperty(self, 'navigator', { value: Object.freeze(nav), writable: false, configurable: false }); } catch {}
  }

  let started = false;
  listen('message', async (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'line' && typeof message.line === 'string') { try { stdinController.enqueue(encoder.encode(message.line + '\n')); } catch {} return; }
    if (message.type !== 'init' || started) return;
    started = true;
    harden();
    Object.defineProperty(self, 'Deno', { value: Deno, writable: false, configurable: false });
    const beat = setInterval(() => post({ type: 'ping' }), 1000);
    try {
      post({ type: 'ready' });
      // Top-level await works because the plugin source runs inside an async function.
      await indirectEval(`(async () => {\n${message.source}\n})()\n//# sourceURL=plugin:${String(message.id).replace(/[^a-z0-9_-]/g, '_')}`);
      post({ type: 'exit', code: 0 });
    } catch (error) {
      post({ type: 'exit', code: 1, error: String(error && error.message || error).slice(0, 500) });
    } finally { clearInterval(beat); }
  });
})();
