// Spike (not for merge): the Bun side of the Go-vs-Bun slice. The real engine (src/engine) and the real local
// socket (src/shell/socket.ts listen), with the agent's 5 s turn and a fake executor, answering the ops the
// real CLI's `taskbox status --json` sends (recheck, view) plus submit for the load. spike/go is the same slice.
import { homedir } from "node:os";
import { create, NEEDS, SETUP_STEPS, shownItems, step, waitingFor, type Event, type Model } from "../../src/engine/index.ts";
import { listen } from "../../src/shell/socket.ts";
import { pathsFor } from "../../src/shell/store.ts";
import { SHELL_VERSION } from "../../src/shell/service.ts";

const TURN_MS = 5_000;
const NAME = "the-box";
const ACCOUNT = { uid: process.getuid!(), guid: "11111111-2222-3333-4444-555555555555", name: "builder" };
let m: Model = create({ name: NAME, uid: ACCOUNT.uid }, "4.0.0");
const me = () => ({ mac: NAME, at: Date.now(), person: true });
const later: Event[] = [];
function send(e: Event): string | undefined {
  const r = step(m, e, Date.now());
  if (r.refused) return r.refused.why;
  m = r.model;
  // The fake executor: a VM is up at once, the job ends a turn later, cleanup at once.
  for (const f of r.effects) {
    if (f.do === "start-item") queueMicrotask(() => void send({ type: "item-up", id: f.id } as Event)), later.push({ type: "item-finished", id: f.id, result: "exit 0" } as Event);
    if (f.do === "clean-up") queueMicrotask(() => void send({ type: "cleaned-up", id: f.id } as Event));
  }
  return undefined;
}
const must = (e: Event) => {
  const why = send(e);
  if (why) throw new Error(`${e.type}: ${why}`);
};
must({ type: "pkg-installed", version: "4.0.0", macos: 26 } as Event);
must({ type: "set-offers", by: me(), offers: { vm: true, host: true, github: true, noSecrets: false, ask: false }, caps: { macos: 2, linux: 8, host: 8 } } as Event);
must({ type: "account-read", account: ACCOUNT } as Event);
must({ type: "set-whole-mac", by: me(), account: { uid: ACCOUNT.uid + 1, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" } } as Event);
for (const s of SETUP_STEPS.slice(1)) must({ type: "setup-step", step: s, state: "done" } as Event);
for (const need of NEEDS) must({ type: "requirement", need, state: "done" } as Event);
must({ type: "facts", facts: { ramGB: 64 } } as Event);
if (m.install.state !== "installed") throw new Error(`not installed: ${m.install.state}`);
// Finished history, as a Mac that has run for a while holds (SPIKE_ITEMS, default 1,000).
const seed = Number(process.env.SPIKE_ITEMS ?? 1000);
for (let i = 0; i < seed; i++) {
  must({ type: "submit", by: me(), item: { id: `old-${i}`, kind: "linux", shape: "job", memoryGB: 1 } } as Event);
  await settle();
  for (const e of later.splice(0)) send(e);
  await settle();
}
if (Object.values(m.items).filter((i) => i.state === "done").length !== seed) throw new Error("seed didn't finish");
async function settle() {
  for (let k = 0; k < 4; k++) await Promise.resolve();
}

const viewOf = () => {
  const now = Date.now();
  const shown = shownItems(m, now);
  return {
    ok: true, agent: SHELL_VERSION, name: m.self.name, install: m.install.state, version: m.install.version, generation: m.admission.generation,
    view: { self: { word: "Ready" }, offered: [], peers: [], needsYou: [], alarms: [] },
    items: shown.items.map((i) => {
      const reason = waitingFor(m, i, now);
      return { id: i.id, state: i.state, kind: i.kind, shape: i.shape, from: i.from, since: i.since, ...(reason ? { reason } : {}) };
    }),
    ...(shown.older ? { older: shown.older } : {}),
  };
};

const paths = pathsFor(homedir());
listen(paths.socket, ACCOUNT.uid, async (req, write, end) => {
  switch (req.op) {
    case "view":
      write(viewOf());
      return end();
    case "recheck":
      write({ ok: true, agent: SHELL_VERSION });
      return end();
    case "submit": {
      const why = send({ type: "submit", by: me(), item: { id: String(req.id), kind: "linux", shape: "job", memoryGB: 1 } } as Event);
      write(why ? { ok: false, why } : { ok: true, agent: SHELL_VERSION });
      return end();
    }
    default:
      write({ ok: false, why: "unknown op" });
      return end();
  }
}, (msg) => console.error(msg));
// The agent's turn: the jobs that ran a turn finish, then the clock's tick.
setInterval(() => {
  for (const e of later.splice(0)) send(e);
  send({ type: "tick" } as Event);
}, TURN_MS);
console.log(`ready ${Object.keys(m.items).length}`);
