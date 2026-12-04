// Where the background process keeps its files, and the one state file: the engine's stored model plus the
// shell's own small records, written whole and atomically (a temp file, fsync, rename, fsync the folder), so a
// crash or power cut leaves the old file or the new one, never half of either.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkInvariants, create, INSTALL, type Model, SETUP_STEPS, stored } from "../engine/index.ts";

export interface Paths {
  dir: string; // ~/Library/Application Support/taskbox: the user's own, 0700
  state: string;
  socket: string;
  items: string; // each item's payload and outputs
  key: string; // this Mac's device key handle (the Secure Enclave holds the key itself)
  marker: string; // the update marker, read first at start
  binding: string; // the account binding's stand-in, until the pkg writes the machine-wide one
  log: string;
}

export const pathsFor = (home: string, dir = join(home, "Library", "Application Support", "taskbox")): Paths => ({
  dir,
  state: join(dir, "state.json"),
  socket: join(dir, "agent.sock"),
  items: join(dir, "items"),
  key: join(dir, "key"),
  marker: join(dir, "updating.json"),
  binding: join(dir, "binding.json"),
  log: join(home, "Library", "Logs", "taskbox", "agent.log"),
});

// The shell's own records beside the model: where each paired Mac answers, and the agent's past starts.
export interface ShellRecord {
  addresses: Record<string, string>; // peer name: host or host:port it answers at
  starts: number[]; // starts that followed a crash, not a clean stop or a reboot (Health: restart loop)
  running: boolean; // set while the agent runs; still set at the next start means it crashed
  boot: string; // the boot it ran in (kern.boottime), so a reboot isn't counted as a crash
  person?: string; // this Mac's person key, pinned the first time the agent read it: every person's proof here checks against it
}

export interface Saved {
  v: 1;
  model: ReturnType<typeof stored>;
  shell: ShellRecord;
}

export const freshShell = (): ShellRecord => ({ addresses: {}, starts: [], running: false, boot: "" });

export class Unreadable extends Error {}

export function save(path: string, model: Model, shell: ShellRecord): void {
  const text = `${JSON.stringify({ v: 1, model: stored(model), shell } satisfies Saved)}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const d = openSync(dirname(path), "r");
  try {
    fsyncSync(d);
  } finally {
    closeSync(d);
  }
}

// Undefined when there is no state yet. A file that is there but can't be read is never taken for none:
// starting fresh over it would forget the items it holds.
export function load(path: string, self: { name: string; uid: number }, version: string, now: number): { model: Model; shell: ShellRecord } | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Unreadable(`can't read ${path}: ${(e as Error).message}`);
  }
  let v: Saved;
  try {
    v = JSON.parse(text) as Saved;
  } catch {
    throw new Unreadable(`${path} isn't JSON`);
  }
  const m = v?.model;
  if (v?.v !== 1 || !m || typeof m.self?.name !== "string" || !INSTALL.includes(m.install?.state) || typeof m.items !== "object" || typeof m.peers !== "object") throw new Unreadable(`${path} isn't a taskbox state this version reads`);
  // Facts are observed, never stored: a fresh start knows only that its user is logged in (it runs).
  // A state saved before services existed has none.
  // A state saved by an earlier candidate may hold a setup step or offer since cut (permissions, gui): dropped.
  const fresh = create(self, version);
  const setup = Object.fromEntries(SETUP_STEPS.map((s) => [s, m.install.setup?.[s] ?? fresh.install.setup[s]]));
  const { vm, host, github, noSecrets } = m.settings?.offers ?? fresh.settings.offers;
  const settings = { ...m.settings, offers: { vm, host, github, noSecrets } };
  const model: Model = { ...m, install: { ...m.install, setup }, settings, services: m.services ?? {}, self: { name: m.self.name, uid: self.uid }, facts: fresh.facts } as Model;
  const broken = checkInvariants(model, { prev: model, now, event: { type: "tick" }, effects: [] });
  if (broken.length) throw new Unreadable(`${path} breaks invariant ${broken.map((b) => `${b.n} (${b.text})`).join(", ")}`);
  return { model, shell: { ...freshShell(), ...v.shell } };
}

export const removeTemp = (path: string) => rmSync(`${path}.tmp-${process.pid}`, { force: true });
