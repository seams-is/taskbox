// Where the background process keeps its files, and the one state file: the engine's stored model plus the
// shell's own small records, written whole and atomically (a temp file, fsync, rename, fsync the folder), so a
// crash or power cut leaves the old file or the new one, never half of either. The copy before each save stays
// beside it (state.prev.json), so a state file damaged on disk is recovered from it, losing only the last change.
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { NAME } from "./dev.ts";
import { checkLoaded, create, idsOf, INSTALL, migrate, type Model, type stored, storedView } from "../engine/index.ts";
import { say } from "../copy/copy.ts";

export interface Paths {
  dir: string; // ~/Library/Application Support/taskbox: the user's own, 0700
  state: string;
  socket: string;
  items: string; // each item's payload and outputs
  key: string; // this Mac's device key handle (the Secure Enclave holds the key itself)
  marker: string; // taskbox's own updater's marker, up to v4.0.0-rc.5: removed at start
  binding: string; // the account binding's stand-in, until the pkg writes the machine-wide one
  log: string;
}

// not copy: a path
export const pathsFor = (home: string, dir = join(home, "Library", "Application Support", NAME)): Paths => ({
  dir,
  state: join(dir, "state.json"),
  socket: join(dir, "agent.sock"),
  items: join(dir, "items"),
  key: join(dir, "key"),
  marker: join(dir, "updating.json"),
  binding: join(dir, "binding.json"),
  log: join(home, "Library", "Logs", NAME, "agent.log"),
});

// The shell's own records beside the model: where each paired Mac answers, and the agent's past starts.
export interface ShellRecord {
  addresses: Record<string, string>; // machine id: host or host:port it answers at
  certs?: Record<string, string>; // machine id: its TLS certificate (DER, base64), pinned at pairing on the direct path
  starts: number[]; // starts that followed a crash, not a clean stop or a reboot (Health: restart loop)
  running: boolean; // set while the agent runs; still set at the next start means it crashed
  boot: string; // the boot it ran in (kern.boottime), so a reboot isn't counted as a crash
  handover?: string; // the person key paired Macs were marked to be handed over to, or "lost" (handover.ts)
  instance?: string; // OTel's service.instance.id for this Mac's taskbox (otlp.ts): a random UUID, made once
}

export interface Saved {
  v: 1;
  model: ReturnType<typeof stored>;
  shell: ShellRecord;
}

export const freshShell = (): ShellRecord => ({ addresses: {}, starts: [], running: false, boot: "" });

export class Unreadable extends Error {}

// The copy saved just before the latest: a hard link to the old file, so keeping it costs no write.
export const prevOf = (path: string) => path.replace(/\.json$/, ".prev.json");
// A state file taskbox couldn't read, kept beside the state for a bug report, then deleted by taskbox after
// DAMAGED_KEPT_MS, as long as a finished job's record is kept.
const DAMAGED = /^state\.damaged-.+\.json$/;
export const DAMAGED_KEPT_MS = 30 * 24 * 3600_000;
// Deletes the kept files older than DAMAGED_KEPT_MS (their time is when they were kept). Returns those deleted.
export function dropDamaged(dir: string, now: number): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => DAMAGED.test(f));
  } catch {
    return [];
  }
  return names.map((f) => join(dir, f)).filter((f) => {
    try {
      if (now - statSync(f).mtimeMs < DAMAGED_KEPT_MS) return false;
      rmSync(f, { force: true });
      return true;
    } catch {
      return false;
    }
  });
}

export function save(path: string, model: Model, shell: ShellRecord): void {
  const text = `${JSON.stringify({ v: 1, model: storedView(model), shell } satisfies Saved)}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  keepPrevious(path);
  renameSync(tmp, path);
  const d = openSync(dirname(path), "r");
  try {
    fsyncSync(d);
  } finally {
    closeSync(d);
  }
}

// The state file as it stands becomes the previous copy, replacing the last one in one rename. Never in the way
// of a save: with no state file (none yet, or one just kept aside) the last copy stays.
function keepPrevious(path: string): void {
  const prev = prevOf(path);
  const tmp = `${prev}.tmp-${process.pid}`;
  try {
    rmSync(tmp, { force: true });
    linkSync(path, tmp);
    renameSync(tmp, prev);
  } catch {
    rmSync(tmp, { force: true });
  }
}

// What load recovered from, when the state file couldn't be read: the copy before it, or nothing (fresh). kept:
// where the files it couldn't read now are. why: what was wrong, for the log.
export interface Damaged {
  from: "previous" | "fresh";
  kept: string[];
  why: string;
}
type Self = Model["self"];

// Undefined when there is no state yet. A file that is there but can't be read is never taken for none, nor
// left in place: it is kept aside as state.damaged-TIME.json, and the state comes from the copy before it, or,
// when that can't be read either (kept aside too), starts afresh. damaged says which, so the person is told.
export function load(path: string, self: Self, version: string, now: number): { model: Model; shell: ShellRecord; damaged?: Damaged } | undefined {
  let why: string;
  try {
    return read(path, self, version, now);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    why = e.message;
  }
  const kept = [keepAside(path, now)];
  const prev = prevOf(path);
  try {
    const got = read(prev, self, version, now);
    if (got) return { ...got, damaged: { from: "previous", kept, why } };
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    kept.push(keepAside(prev, now, "-previous"));
    why = `${why}; ${e.message}`;
  }
  return { model: create(self, version), shell: freshShell(), damaged: { from: "fresh", kept, why } };
}

function keepAside(file: string, now: number, tag = ""): string {
  const to = join(dirname(file), `state.damaged-${new Date(now).toISOString().replace(/[:.]/g, "-")}${tag}.json`);
  renameSync(file, to);
  utimesSync(to, now / 1000, now / 1000); // kept now: its 30 days start here
  return to;
}

function read(path: string, self: Self, version: string, now: number): { model: Model; shell: ShellRecord } | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Unreadable(say("state.unreadable", { path, why: (e as Error).message }));
  }
  let v: Saved;
  try {
    v = JSON.parse(text) as Saved;
  } catch {
    throw new Unreadable(say("state.not-json", { path }));
  }
  const m = v?.model;
  if (v?.v !== 1 || !m || typeof m.self?.name !== "string" || !(INSTALL.includes(m.install?.state) || (m.install?.state as string) === "updating") || typeof m.items !== "object" || (typeof m.machines !== "object" && typeof (m as { peers?: unknown }).peers !== "object")) throw new Unreadable(say("state.other-version", { path }));
  // Facts are observed, never stored: a fresh start knows only that its user is logged in (it runs). A state
  // saved by an earlier version is brought up to this one's (the engine's migrate).
  const old = m as Parameters<typeof migrate>[0];
  const model: Model = migrate(old, create({ ...self, name: m.self.name }, version));
  // Only what can't change while taskbox is off: an old state is no damaged one (the first step catches it up).
  const broken = checkLoaded(model, now);
  if (broken.length) throw new Unreadable(say("state.breaks", { path, broken: broken.map((b) => say("state.invariant", { n: b.n, text: b.text })).join(", ") }));
  // Until v4.0.0-rc.8 the shell's records were by name: each goes to its machine's id, as the model's did.
  const shell = { ...freshShell(), ...v.shell };
  if (old.peers) {
    const ids = idsOf(old, self.id);
    const byId = (r: Record<string, string> = {}) => Object.fromEntries(Object.entries(r).flatMap(([name, v]) => (ids[name] ? [[ids[name], v]] : [])));
    shell.addresses = byId(shell.addresses);
    if (shell.certs) shell.certs = byId(shell.certs);
  }
  return { model, shell };
}

