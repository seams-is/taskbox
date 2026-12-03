// taskbox diagnose: a bundle of logs, daemons, accounts, folders, settings sources and records (diagnose.ts).
// From the controller it is signed, since the guard log names the box's accounts: the guard builds the bundle and leaves
// it for the agent account alone to read once. At the box, an admin's run writes the same files to the admin's own folder.
import { chmodSync, chownSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoxCtx, CommandSpec, Option, Outcome } from "../command.ts";
import { cli, guard as words } from "../copy/index.ts";

export const HOURS: Option = { name: "--hours", value: "N", check: (v) => /^[1-9][0-9]{0,2}$/.test(v) && Number(v) <= 168 };

async function atBox(c: BoxCtx): Promise<Outcome> {
  if (c.uid !== (c.ops.rootUid ?? 0) || !c.env.SUDO_USER || !/^[a-z_][a-z0-9_.-]{0,31}$/.test(c.env.SUDO_USER)) {
    const line = words.diagnoseNeedsAdmin;
    c.say(line);
    return { exit: 1, error: { code: "denied", message: line, fix: null, who: "at-the-box" } };
  }
  const { diagnoseBundle, bundleFiles, DIAGNOSE_HOURS } = await import("../diagnose.ts");
  const { loadConfig } = await import("../config.ts");
  const hours = typeof c.opts.hours === "string" ? Number(c.opts.hours) : DIAGNOSE_HOURS;
  const b = await diagnoseBundle({ sys: c.ops.sys, cfg: loadConfig(c.own.app, c.own.boxSettings), p: c.own, ...(c.ops.rootUid !== undefined ? { rootUid: c.ops.rootUid } : {}) }, hours);
  const stamp = String(b.at).replace(/[:.]/g, "-");
  const dir = join(c.root, "Users", c.env.SUDO_USER, "Library", "Application Support", "taskbox", "diagnose", `${c.names.project}-${stamp}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ids = [Number(c.env.SUDO_UID), Number(c.env.SUDO_GID)];
  const own = (path: string) => {
    if (ids.every(Number.isSafeInteger)) (c.deps.chown ?? chownSync)(path, ids[0]!, ids[1]!);
  };
  own(dir);
  for (const [name, text] of Object.entries(bundleFiles(b))) {
    writeFileSync(join(dir, name), text, { mode: 0o600 });
    own(join(dir, name));
  }
  c.say(words.diagnoseWrote(dir));
  return { exit: 0, result: { path: dir } };
}

// As the agent account, once the guard answered: the bundle it left, read and removed in the same step.
async function fetched(c: BoxCtx, o: Outcome): Promise<Outcome> {
  if (typeof o === "number" || o.exit !== 0) return o;
  const id = String(o.result?.request ?? "");
  const { bundleDir, DIAGNOSE_ID } = await import("../diagnose.ts");
  if (!DIAGNOSE_ID.test(id)) return o;
  const file = join(bundleDir(c.own), `${id}.json`);
  try {
    const bundle = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return { ...o, result: { ...o.result, bundle } };
  } catch {
    const line = words.diagnoseNotLeft;
    c.say(line);
    return { exit: 1, result: o.result ?? {}, error: { code: "failed", message: line, fix: null, who: null } };
  } finally {
    try {
      chmodSync(file, 0o000);
      rmSync(file, { force: true });
    } catch {}
  }
}

export const commands: CommandSpec[] = [
  {
    path: ["diagnose"],
    summary: cli.summaryDiagnose,
    who: ["admin", "owner"],
    flags: ["json", "signed"],
    options: [HOURS],
    shell: true,
    run: atBox,
    afterSigned: fetched,
  },
];
