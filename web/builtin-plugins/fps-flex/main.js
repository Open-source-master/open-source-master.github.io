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
const MODES = [
  "uncapped",
  "mailbox",
  "immediate",
  "fifo",
  "fifo-relaxed",
  "auto",
  "off"
];
const DEFAULT_MODE = "uncapped";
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
      `could not read your preferences: ${got.status}` + (got.capability ? ` (needs ${got.capability})` : "") + (got.message ? ` (${got.message})` : "") + `. Using ${DEFAULT_MODE}.`
    );
    answers = {};
  }
}
let mode = DEFAULT_MODE;
const wanted = typeof answers.mode === "string" ? answers.mode.trim().toLowerCase() : "";
if (wanted && MODES.includes(wanted)) {
  mode = wanted;
} else if (wanted) {
  await log(
    `mode is "${answers.mode}", which is not one of ${MODES.join(", ")}. Using ${DEFAULT_MODE}.`
  );
}
const CAPS = ["240", "165", "144", "120", "60", "default"];
const DEFAULT_CAP = "default";
let cap = DEFAULT_CAP;
const wantedCap = typeof answers.cap === "string" ? answers.cap.trim().toLowerCase() : "";
if (wantedCap && CAPS.includes(wantedCap)) {
  cap = wantedCap;
} else if (wantedCap) {
  await log(
    `cap is "${answers.cap}", which is not one of ${CAPS.join(", ")}. Using ${DEFAULT_CAP}.`
  );
}
const values = { CordialPresentMode: mode };
if (cap !== "default") {
  values.DFIntTaskSchedulerTargetFps = cap;
}
const set = await call("flags.set", { values });
if (set.status === "ok") {
  await log(
    `present mode set to ${mode}, frame rate cap ${cap}. Takes effect at the next launch.`
  );
} else {
  await log(
    `could not set the present mode: ${set.status}` + (set.capability ? ` (needs ${set.capability})` : "") + (set.message ? ` (${set.message})` : "") + `. The frame rate is whatever the engine asked for.`
  );
}
