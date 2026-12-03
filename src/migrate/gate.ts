// The loop's first lines at the move, as the service account before anything is read: writes loop-start.json so the guard can tell the new loop, removes stopped.json and drain.json (root writes nothing in the service account's home),
// and waits gated until the journal lifts the gate. Exits 75 once /opt/taskbox names another install.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeOwnedText } from "../core/rootfile.ts";
import { readJournal } from "./journal.ts";
import { update } from "../copy/index.ts";

export const GATE_POLL_MS = 5_000;
export const WAITING = update.gateWaiting;

export interface GateDeps {
  root: string;
  serviceHome: string;
  serviceUid: number;
  pid: number;
  install: string | undefined;
  now(): number;
  sleep(ms: number): Promise<void>;
  moved(): boolean;
  settingsReadable(): boolean;
  log(line: string): void;
  rootUid?: number;
}

export const loopStartPath = (serviceHome: string) => join(serviceHome, ".taskbox", "loop-start.json");
const stateDir = (root: string) => join(root, "opt/taskbox-state");

export interface LoopStart {
  v: 1;
  pid: number;
  install: string;
  at: number;
}

export function writeLoopStart(d: Pick<GateDeps, "serviceHome" | "serviceUid" | "pid" | "install" | "now">): void {
  if (!d.install) return;
  mkdirSync(join(d.serviceHome, ".taskbox"), { recursive: true, mode: 0o700 });
  const s: LoopStart = { v: 1, pid: d.pid, install: d.install, at: d.now() };
  writeOwnedText(loopStartPath(d.serviceHome), `${JSON.stringify(s)}\n`, { mode: 0o644, owner: d.serviceUid });
}

export function dropV2Marks(serviceHome: string, project: string | undefined): void {
  if (!project || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) return;
  for (const f of ["stopped.json", "drain.json"]) rmSync(join(serviceHome, ".taskbox", project, f), { force: true });
}

export async function loopGate(d: GateDeps): Promise<number | undefined> {
  writeLoopStart(d);
  let said = false;
  for (;;) {
    if (d.moved()) return 75;
    const j = readJournal(stateDir(d.root), d.rootUid ?? 0);
    if (j.kind === "ok") dropV2Marks(d.serviceHome, j.value.project);
    // A journal it can't read keeps the gate: only the guard's own word lifts it.
    const gated = j.kind === "ok" ? j.value.lifted !== true : j.kind === "bad" || !d.settingsReadable();
    if (!gated) return undefined;
    if (!said) d.log(update.logGateNoVm(WAITING));
    said = true;
    await d.sleep(GATE_POLL_MS);
  }
}
