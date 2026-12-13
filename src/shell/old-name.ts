// TEMPORARY: the move from the product's old name, taskbox, for the rename release only. Delete this file and
// every caller in the release after it (test/old-name.test.ts lists them; its allowlist is empty then). The old
// feed's last item is the rename release, so every Mac passes through this code once, and no Mac needs it after.
// What it carries and what it doesn't (fresh identities: pair again, connect GitHub again):
//   - the engine's settings, from ~/Library/Application Support/taskbox: carried (offers, sizes, the whole-Mac
//     account); paired Macs, items, services, the device key and the GitHub App record: not. The old folder and
//     ~/Library/Logs/taskbox are then deleted.
//   - job markers ::taskbox-step:: and the like, job variables TASKBOX_ITEM/TASKBOX_WORK, runner labels taskbox and
//     taskbox-no-secrets, VMs named tb-…, the runner group "taskbox" (renamed): taken alongside the new ones.
//   - what only the person may delete (workshop tidy): the old Secure Enclave identities, the old GitHub key in the
//     login keychain, and the old bundle ID's preferences, caches and privacy permissions.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEV } from "./dev.ts";
import type { Runner } from "./run.ts";
import { say } from "../copy/copy.ts";

export const OLD_NAME = DEV ? "taskbox-dev" : "taskbox"; // not copy: a name
export const OLD_BUNDLE = DEV ? "is.seams.taskbox.dev" : "is.seams.taskbox";
export const OLD_LABEL = "taskbox";
export const OLD_NO_SECRETS_LABEL = "taskbox-no-secrets";
export const OLD_GROUP_NAME = "taskbox";
export const OLD_VM_PREFIX = "tb-";
// A job's marker under its old name, as the new one: ::taskbox-step:: is ::workshop-step::.
export const OLD_MARK = /^taskbox-(step|step-end|progress)$/;
export const fromOldMark = (cmd: string): string => cmd.replace(OLD_MARK, "workshop-$1");
// The variables a job got under the old name, beside the new ones.
export const oldJobVars = (item: string, work: string): Record<string, string> => ({ TASKBOX_ITEM: item, TASKBOX_WORK: work });

// The engine's first start under the new name: the old folder's settings into a new state file, then the old
// folder and logs deleted. Nothing happens once the new state file is there, or with no old folder. Returns
// the lines to log.
export function carryOldSettings(home: string, newDir: string): string[] {
  const oldDir = join(home, "Library", "Application Support", OLD_NAME); // not copy: a path
  const oldLogs = join(home, "Library", "Logs", OLD_NAME);
  if (!existsSync(oldDir)) return [];
  const said: string[] = [];
  const state = join(newDir, "state.json");
  if (!existsSync(state)) {
    try {
      const saved = JSON.parse(readFileSync(join(oldDir, "state.json"), "utf8")) as { v?: number; model?: Record<string, unknown> };
      if (saved.v !== 1 || !saved.model || typeof saved.model !== "object") throw new Error(say("oldname.unreadable"));
      const m = saved.model;
      // Settings only: no peer, item, service or warm VM carries, so the Macs pair again under the new name.
      const model = { ...m, items: {}, services: {}, warm: {}, peers: {} };
      mkdirSync(newDir, { recursive: true, mode: 0o700 });
      const tmp = `${state}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify({ v: 1, model, shell: { addresses: {}, starts: [], running: false, boot: "" } })}\n`, { mode: 0o600 });
      renameSync(tmp, state);
      said.push(say("oldname.carried", { from: oldDir }));
    } catch (e) {
      // Not carried: the new name starts afresh, and the old folder stays for a bug report until tidy.
      return [say("oldname.not-carried", { from: oldDir, why: e instanceof Error ? e.message : String(e) })];
    }
  }
  for (const d of [oldDir, oldLogs]) {
    try {
      rmSync(d, { recursive: true, force: true });
      said.push(say("oldname.deleted", { path: d }));
    } catch (e) {
      said.push(say("oldname.not-deleted", { path: d, why: e instanceof Error ? e.message : String(e) }));
    }
  }
  return said;
}

// What the old name left that only this account's person may delete: listed by workshop tidy, deleted on Enter.
export interface Leftover {
  what: string;
  remove(): Promise<string | undefined>; // undefined: deleted; else why not
}
export const SC_AUTH = "/usr/sbin/sc_auth";
export const SECURITY = "/usr/bin/security";
export const TCCUTIL = "/usr/bin/tccutil";

// sc_auth list-ctk-identities' lines: each key's 40-hex hash and its label. The old name's are labelled taskbox-….
export function oldIdentities(out: string): { hash: string; label: string }[] {
  const found = new Map<string, string>();
  for (const line of out.split("\n").slice(0, 1000)) {
    const w = line.trim().split(/\s+/);
    const label = w.find((x) => /^taskbox-[A-Za-z0-9-]{1,64}$/.test(x));
    const h = w.filter((x) => /^[0-9A-Fa-f]{40}$/.test(x));
    if (label && h.length === 1) found.set(h[0]!.toUpperCase(), label);
  }
  return [...found].map(([hash, label]) => ({ hash, label }));
}

export async function leftovers(run: Runner, home: string): Promise<Leftover[]> {
  const out: Leftover[] = [];
  const ok = (code: number | null, what: string) => (code === 0 ? undefined : say("oldname.tidy-failed", { what, code: String(code) }));
  const ids = await run([SC_AUTH, "list-ctk-identities"], { limitMs: 30_000, maxBytes: 200_000 });
  if (ids.code === 0)
    for (const { hash, label } of oldIdentities(ids.stdout))
      out.push({ what: say("oldname.tidy-identity", { label, hash }), remove: async () => ok((await run([SC_AUTH, "delete-ctk-identity", "-h", hash], { limitMs: 30_000, maxBytes: 64_000 })).code, label) });
  const item = `${OLD_NAME}-github-app`;
  if ((await run([SECURITY, "find-generic-password", "-s", item], { limitMs: 30_000, maxBytes: 64_000 })).code === 0)
    out.push({ what: say("oldname.tidy-github-key", { item }), remove: async () => ok((await run([SECURITY, "delete-generic-password", "-s", item], { limitMs: 60_000, maxBytes: 64_000 })).code, item) });
  const lib = join(home, "Library");
  const files: string[] = [];
  for (const sub of ["Preferences", "Caches", "HTTPStorages", "Saved Application State"]) { // not copy: paths
    let names: string[] = [];
    try {
      names = readdirSync(join(lib, sub));
    } catch {}
    for (const n of names) if (n === OLD_BUNDLE || n.startsWith(`${OLD_BUNDLE}.`)) files.push(join(lib, sub, n));
  }
  if (files.length)
    out.push({
      what: say("oldname.tidy-bundle", { bundle: OLD_BUNDLE, n: String(files.length) }),
      async remove() {
        const r = await run([TCCUTIL, "reset", "All", OLD_BUNDLE], { limitMs: 30_000, maxBytes: 64_000 });
        for (const f of files) rmSync(f, { recursive: true, force: true });
        return ok(r.code, "tccutil");
      },
    });
  return out;
}
