const enc = new TextEncoder();
const dec = new TextDecoder();
let nextId = 1;
const pending = /* @__PURE__ */ new Map();
let onPush = () => {
};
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
      } else if (typeof msg.event === "string") {
        onPush(msg);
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
const DEFAULT_GROUP = "32380007";
function waitForInit(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    onPush = (p) => {
      if (p.event !== "cordial/init") return;
      clearTimeout(timer);
      onPush = () => {
      };
      resolve(p.payload ?? null);
    };
  });
}
const init = await waitForInit(2e3);
let answers = init?.preferences ?? null;
if (answers === null || typeof answers !== "object") {
  const got = await call("preferences.get");
  if (got.status === "ok") {
    answers = got.result;
  } else {
    await log(
      `could not read your preferences: ${got.status}` + (got.capability ? ` (needs ${got.capability})` : "") + `. Using ${DEFAULT_GROUP}.`
    );
    answers = {};
  }
}
const raw = typeof answers.group_id === "string" ? answers.group_id.trim() : "";
let group = DEFAULT_GROUP;
if (raw === "") {
  group = answers.group_id === void 0 ? DEFAULT_GROUP : null;
} else if (/^\d+$/.test(raw)) {
  group = raw;
} else {
  await log(
    `group is ${JSON.stringify(answers.group_id)}, which is not a group id (digits only). Using ${DEFAULT_GROUP}.`
  );
}
const set = await call("flags.set", {
  values: group === null ? {} : { DFIntCanHideGuiGroupId: group }
});
if (set.status !== "ok") {
  await log(
    `could not set the flag: ${set.status}` + (set.capability ? ` (needs ${set.capability})` : "") + (set.message ? ` (${set.message})` : "")
  );
} else if (group === null) {
  await log("interface hiding turned off; the flag is cleared at the next launch.");
} else {
  await log(
    `interface hiding will use group ${group} from the next launch. The shortcuts only work if your account is in that group -- Cordial cannot check, so if nothing happens, check that first. Ctrl+Shift+G hides the Roblox menus and top bar, Ctrl+Shift+C game-defined screen GUIs, Ctrl+Shift+N names and tags, Ctrl+F+B 3D-space GUIs.`
  );
}
