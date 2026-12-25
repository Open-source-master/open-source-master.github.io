// GL smoke test worker: runs a freestanding x86-64 guest (build/gl-smoke) inside Blink.
// The guest issues Cordial EGL/GLES3 commands (syscall 4095) that Blink dispatches to
// the WebGL2 context of the transferred OffscreenCanvas.
import createBlinkModule from './build/cordial-blink.mjs';
self.onmessage = async ({ data }) => {
  const say = line => postMessage({ log: line });
  try {
    const M = await createBlinkModule({
      noInitialRun: true,
      canvas: data.canvas,
      print: say,
      printErr: l => say('[stderr] ' + l),
      locateFile: f => new URL('./build/' + (f === 'blink.wasm' ? 'cordial-blink.wasm' : f), import.meta.url).href,
    });
    const program = /^[a-z0-9-]+$/.test(data.program || '') ? data.program : 'gl-smoke';
    const elf = new Uint8Array(await (await fetch(new URL(`./build/${program}`, import.meta.url))).arrayBuffer());
    M.FS.writeFile(`/${program}`, elf, { mode: 0o755 });
    say(`blink ready; launching /${program} (${elf.length} bytes)`);
    try { M.callMain([`/${program}`]); } catch (e) { say('callMain ended: ' + (e && e.message || e)); }
    // Software mode: read the pixels the guest presented back out of the 2D canvas.
    if (M.cordialCtx2d) for (const [x, y] of [[0, 0], [64, 48], [127, 95], [4, 4]]) say(`canvas pixel ${x},${y} = ${[...M.cordialCtx2d.getImageData(x, y, 1, 1).data].join(',')}`);
  } catch (e) { say('FATAL: ' + (e && e.stack || e)); }
  postMessage({ done: true });
};
