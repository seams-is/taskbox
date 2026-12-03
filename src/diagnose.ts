// taskbox diagnose: one bundle of what a person needs to see why a box misbehaves, built by root from readers
// taskbox already has. It holds no key, token or password: logs and every other string go through scrubText,
// folders show owner and mode only, the keeper's keys folder is never listed, box.json shows its key names only,
// and ops show their type and state, never their params.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRecord } from "./accounts.ts";
import { AGENT_LABEL, type Config, GUARD_LABEL, type Paths, readStateJson, TAILSCALED_LABEL } from "./config.ts";
import { readBoxFile } from "./boxsettings.ts";
import { listOps } from "./core/ops.ts";
import { rootStateOf } from "./core/paths.ts";
import { BROKER_ACCOUNT, BROKER_LABEL, GUARDWATCH_LABEL, runningPid, watchPaths } from "./guardwatch.ts";
import { ROLLBACK_LABEL, rollbackWatchState } from "./hop.ts";
import { brokerPathsOf } from "./keys.ts";
import { readInForce, readState, settingsFiles } from "./settings/inforce.ts";
import { scrubText } from "./shared.ts";
import type { Sys } from "./sys.ts";
import { keptInstalls } from "./update/records.ts";

export const DIAGNOSE_HOURS = 24;
export const MAX_HOURS = 168;
export const LOG_LINES = 600;
const LOG_READ_BYTES = 2_000_000;

export interface DiagnoseDeps {
  sys: Sys;
  cfg: Config;
  p: Paths;
  rootUid?: number;
}

export type Bundle = Record<string, unknown>;

function tail(file: string, since: number, scrub: (s: string) => string): string[] {
  let text = "";
  try {
    const buf = readFileSync(file);
    text = buf.subarray(Math.max(0, buf.length - LOG_READ_BYTES)).toString("utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n").filter((l) => {
    const at = Date.parse(l.split(" ", 1)[0] ?? "");
    return l && (!Number.isFinite(at) || at >= since);
  });
  return lines.slice(-LOG_LINES).map((l) => scrub(l).slice(0, 300));
}

function folder(path: string): Record<string, unknown> {
  try {
    const st = lstatSync(path);
    return { path, owner: st.uid, mode: (st.mode & 0o7777).toString(8), kind: st.isSymbolicLink() ? "link" : st.isDirectory() ? "folder" : "file" };
  } catch {
    return { path, missing: true };
  }
}

const isFile = (p: string) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

async function daemon(sys: Sys, domain: string, label: string, plist: string): Promise<Record<string, unknown>> {
  const r = await sys.run("/bin/launchctl", ["print", `${domain}/${label}`], { timeoutMs: 10_000 }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  const exit = /^\tlast exit code = (.+)$/m.exec(r.stdout)?.[1];
  const state = /^\tstate = (.+)$/m.exec(r.stdout)?.[1];
  return { label, plist: isFile(plist), loaded: r.code === 0, ...(state ? { state: state.slice(0, 40) } : {}), ...(r.code === 0 ? { pid: runningPid(r.stdout) ?? null } : {}), ...(exit ? { lastExit: exit.slice(0, 60) } : {}) };
}

async function uid(sys: Sys, name: string): Promise<number | null> {
  const r = await sys.run("/usr/bin/id", ["-u", name], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "" }));
  return r.code === 0 && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : null;
}

export async function diagnoseBundle(d: DiagnoseDeps, hours = DIAGNOSE_HOURS): Promise<Bundle> {
  const root = d.rootUid ?? 0;
  const now = d.sys.now();
  const since = now - Math.min(Math.max(1, hours), MAX_HOURS) * 3_600_000;
  const scrub = (s: string) => scrubText(s, d.p.serviceHome);
  const w = watchPaths(d.p);
  const b = brokerPathsOf(d.p);
  const s = rootStateOf(d.p);
  const serviceUid = await uid(d.sys, d.p.service);
  const agent = d.cfg.accounts.agent;
  const rec = readRecord(d.p.accountsRecord);
  const account = async (name: string | undefined) => (name === undefined ? null : { name, uid: await uid(d.sys, name), recorded: rec.made[name]?.role ?? null });
  const set = settingsFiles(s.dir);
  const st = readState(set, root);
  const inf = readInForce(set, root);
  const box = readBoxFile(d.p.boxSettings, root);
  const watch = rollbackWatchState(d.p);
  return {
    at: new Date(now).toISOString(),
    hours: Math.round((now - since) / 3_600_000),
    release: readStateJson<{ tag?: unknown }>(d.p.installed)?.tag ?? null,
    logs: { guard: tail(d.p.guardLog, since, scrub), loop: tail(d.p.log, since, scrub) },
    daemons: [
      await daemon(d.sys, "system", GUARD_LABEL, d.p.guardPlist),
      await daemon(d.sys, "system", GUARDWATCH_LABEL, w.plist),
      await daemon(d.sys, "system", BROKER_LABEL, w.brokerPlist),
      await daemon(d.sys, "system", TAILSCALED_LABEL, d.p.tailscaledPlist),
      await daemon(d.sys, "system", ROLLBACK_LABEL, join(dirname(d.p.guardPlist), `${ROLLBACK_LABEL}.plist`)),
      ...(serviceUid !== null ? [await daemon(d.sys, `gui/${serviceUid}`, AGENT_LABEL, d.p.agentPlist)] : []),
    ],
    accounts: { service: await account(d.p.service), agent: await account(agent), keeper: await account(BROKER_ACCOUNT) },
    folders: [folder(s.dir), folder(join(s.dir, "agent-spool")), folder(b.dir), folder(b.keys), folder(b.run), folder(b.guard), folder(b.log), folder(b.beatDir), folder(b.socket), folder(b.guardSocket)],
    settings: {
      inForce: inf.kind === "ok" ? { sha: inf.value.sha } : inf.kind,
      repo: st.kind === "ok" ? (st.value.repo ?? null) : st.kind,
      problem: st.kind === "ok" && st.value.problem ? scrub(st.value.problem.why) : null,
      boxKeys: box.settings ? Object.keys(box.settings).sort() : null,
      ...(box.problem ? { boxProblem: scrub(box.problem) } : {}),
    },
    updates: keptInstalls(dirname(d.p.opt), root).map((k) => ({ version: k.record.version, from: k.record.from, at: k.record.at, ended: k.record.ended, ...(k.record.why ? { why: scrub(k.record.why) } : {}) })),
    rollbackWatch: watch.kind === "read" ? { tag: watch.w.tag, proved: watch.w.proved === true, deadline: watch.w.deadline } : watch.kind,
    ops: listOps({ dir: s.ops, owner: root }, { max: 20 }).ops.map((o) => ({ id: o.id, type: o.type, state: o.state, phase: scrub(o.phase), startedAt: o.startedAt, endedAt: o.endedAt })),
  };
}

// The bundle as files: one JSON, and each log as text, so a person reads it without a tool.
export function bundleFiles(b: Bundle): Record<string, string> {
  const logs = (b.logs ?? {}) as { guard?: string[]; loop?: string[] };
  const { logs: _l, ...rest } = b;
  return { "bundle.json": `${JSON.stringify(rest, null, 2)}\n`, "guard.log": `${(logs.guard ?? []).join("\n")}\n`, "loop.log": `${(logs.loop ?? []).join("\n")}\n` };
}

export const DIAGNOSE_ID = /^rq_[0-9A-HJKMNP-TV-Z]{26}$/;
export const bundleDir = (p: Pick<Paths, "installId">) => join(rootStateOf(p).dir, "diagnose");
export const listBundles = (p: Pick<Paths, "installId">): string[] => {
  try {
    return readdirSync(bundleDir(p));
  } catch {
    return [];
  }
};
