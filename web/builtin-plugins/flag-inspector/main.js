const enc = new TextEncoder();
const dec = new TextDecoder();
let nextId = 1;
const pending = /* @__PURE__ */ new Map();
(async () => {
  let buf = "";
  for await (const chunk of Deno.stdin.readable) {
    buf += dec.decode(chunk);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  }
})();
function call(method, params = {}) {
  const id = nextId++;
  const p = new Promise((resolve) => pending.set(id, resolve));
  Deno.stdout.write(enc.encode(JSON.stringify({ id, method, params }) + "\n"));
  return p;
}
const log = (message) => call("log.write", { message });
const flags = await call("flags.list");
if (flags.status !== "ok") {
  await log(`could not read flags: ${flags.status}`);
} else {
  const entries = flags.result;
  await log(`${entries.length} flag override(s) in effect`);
  for (const e of entries) {
    await log(`  ${e.key} = ${e.value}  (from ${e.source})`);
  }
}
const refused = await call("flags.set", { values: { FFlagAnything: "true" } });
await log(`writing a flag came back: ${refused.status}` + (refused.capability ? ` (needs ${refused.capability})` : ""));
