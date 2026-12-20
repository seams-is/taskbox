// The host-work account, `<mac>-host`, and the one way into it: taskbox-host, the helper Taskbox.app registers
// with SMAppService and the person allows once in Login Items (app/Host/main.swift). The helper makes the
// account, standard, hidden and with no password, and runs a command there with the caller's own stdio. Host jobs
// never run in taskbox's account: when the helper can't be reached, or the account can't be used, they wait.
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { say } from "../../copy/copy.ts";
import type { Procs, RunOut } from "./proc.ts";

// The client's own exit codes (app/Host/main.swift), above any a job returns through it.
export const UNREACHABLE = 210;
export const REFUSED = 211;
export const BROKEN = 212;
export const NOT_STARTED = 213;
// The first stderr line a run's client writes: the job's process group, for the memory watch.
export const PID_LINE = /^\u0001taskbox-host pid (\d+)$/;

export interface HostAccount {
  name: string;
  uid: number;
  home: string;
}
export type HostCheck = "host-helper" | "host-start" | "host-account";
export type HostState = { ok: true; account: HostAccount } | { ok: false; check: HostCheck; why: string };

const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

// The helper's client, beside the engine in the app (Contents/Helpers), or in the installed app when the engine
// runs from a checkout.
export function hostClient(execPath: string, app: string): string {
  return basename(dirname(execPath)) === "Helpers" ? join(dirname(execPath), "taskbox-host") : join(app, "Contents", "Helpers", "taskbox-host");
}

// What the helper's refusal means, and what to do. Codes are the helper's own (app/Host/main.swift refuse).
export function refusalText(code: string, detail: string): { check: HostCheck; why: string } {
  switch (code) {
    case "name-taken":
      return { check: "host-account", why: say("hostwork.name-taken", { name: detail }) };
    case "no-id":
      return { check: "host-account", why: say("hostwork.no-id") };
    case "home":
      return { check: "host-account", why: say("hostwork.home", { path: detail }) };
    case "old":
      return { check: "host-account", why: say("hostwork.old") };
    case "not-bound":
    case "no-binding":
      return { check: "host-account", why: say("hostwork.not-bound") };
    default:
      return { check: "host-account", why: say("hostwork.bug", { code: [code, detail].filter(Boolean).join(" ") }) };
  }
}

// `taskbox-host status`: "NAME UID HOME VERSION", "unreachable", "not-started", or "error CODE DETAIL".
export function statusOf(r: RunOut): HostState {
  const exit = "code" in r.exit ? r.exit.code : -1;
  if (exit === UNREACHABLE) return { ok: false, check: "host-helper", why: say("hostwork.unreachable") };
  if (exit === NOT_STARTED) return { ok: false, check: "host-start", why: say("hostwork.not-started") };
  const out = r.stdout.trim();
  if (exit === REFUSED) {
    const [, code = "", ...rest] = out.split(" ");
    return { ok: false, ...refusalText(code, rest.join(" ")) };
  }
  const m = /^(\S+) (\d+) (\/\S+) \S+$/.exec(out);
  if (exit !== 0 || !m) return { ok: false, check: "host-account", why: say("hostwork.bug", { code: [exit, (r.stderr || out).trim().slice(0, 120)].join(" ") }) };
  return { ok: true, account: { name: m[1]!, uid: Number(m[2]), home: m[3]! } };
}

// Home folders other accounts may open (o+x), the host-work account's own left out: host work could read in them.
export function openHomes(own: string, root = "/Users"): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => n !== "Shared" && !n.startsWith("."))
    .map((n) => join(root, n))
    .filter((p) => {
      if (p === own) return false;
      try {
        const s = lstatSync(p);
        return s.isDirectory() && (s.mode & 0o001) !== 0;
      } catch {
        return false;
      }
    });
}

export class HostWork {
  constructor(
    private procs: Procs,
    readonly client: string,
    private homes: (own: string) => string[] = openHomes,
  ) {}

  // ARGV, run as host work in its home, through the helper.
  as(argv: string[]): string[] {
    return [this.client, "run", ...argv];
  }

  // The account, made by the helper if it is missing, or why host work can't run now.
  async state(): Promise<HostState> {
    const r = await this.procs.run({ argv: [this.client, "status"], env: SYS_ENV, timeoutMs: 60_000 });
    const s = statusOf(r);
    if (!s.ok) return s;
    const open = this.homes(s.account.home);
    if (open.length) return { ok: false, check: "host-account", why: say("hostwork.home-open", { path: open[0]! }) };
    return s;
  }

  // Run as host work and wait: one of the steps around a job (make its folder, unpack, pack, wipe).
  run(argv: string[], o: { stdin?: { file: string }; stdout?: { file: string; max?: number }; timeoutMs?: number } = {}): Promise<RunOut> {
    return this.procs.run({ argv: this.as(argv), env: SYS_ENV, timeoutMs: o.timeoutMs ?? 10 * 60_000, ...(o.stdin ? { stdin: o.stdin } : {}), ...(o.stdout ? { stdout: o.stdout } : {}) });
  }
}

// Host work's checks for the turn's facts: asked every few seconds while one fails, so turning Taskbox on in Login
// Items shows at once, and once a minute while all is well. Each change of why is logged once.
export const HOST_EVERY_MS = 60_000;
export const HOST_FAILING_EVERY_MS = 5_000;
export class HostWatch {
  private last?: { at: number; s: HostState };
  constructor(
    private host: Pick<HostWork, "state">,
    private now: () => number,
    private log: (text: string, level?: "info" | "warn") => void,
  ) {}

  async failing(offered: boolean): Promise<HostCheck[]> {
    if (!offered) {
      this.last = undefined;
      return [];
    }
    if (!this.last || this.now() - this.last.at >= (this.last.s.ok ? HOST_EVERY_MS : HOST_FAILING_EVERY_MS)) {
      const s = await this.host.state();
      const was = this.last?.s;
      if (!s.ok && (!was || was.ok || was.why !== s.why)) this.log(s.why, "warn");
      if (s.ok && (!was || !was.ok || was.account.name !== s.account.name)) this.log(say("hostwork.ready", { name: s.account.name }), "info");
      this.last = { at: this.now(), s };
    }
    const failing: HostCheck[] = [];
    if (this.last.s.ok) return failing;
    if (this.last.s.check === "host-helper") failing.push("host-helper");
    else if (this.last.s.check === "host-start") failing.push("host-start");
    else failing.push("host-account");
    return failing;
  }
}
