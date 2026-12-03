// The basics: the everyday commands, typed by an admin and by root, in each state a box can be in.
// Each run goes through main on a fake box under a temp root. Its stdout, stderr and exit go to a
// transcript: BASICS_TRANSCRIPT names the markdown file, which CI uploads (.github/workflows/ci.yml).
//
// What is checked, for every run: no line says "agents fix it", shows a stack trace, "undefined" or
// "[object"; text shows no "Now:", "Did:" or "Next: Nothing to do"; --version and help exit 0; and the exit is the one TABLE expects. TABLE is the only
// place to change when a command's words or exit change.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CliDeps, main } from "../src/cli.ts";
import { paths } from "../src/config.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { rollbackWatchPaths, writeRollbackWatch } from "../src/hop.ts";
import { type Journal, STEPS, writeJournal } from "../src/migrate/journal.ts";
import { convertV2, writeV2Copy } from "../src/migrate/v2settings.ts";
import { updateFiles } from "../src/update/box.ts";
import { writeInstallRecord, writeMarks } from "../src/update/records.ts";
import { statementText } from "../src/release.ts";
import { statementFor } from "./release-fixture.ts";
import { FakeSys } from "./fake.ts";
import { fakeLaunchd, quietBox, tempRoot, testBox } from "./helpers.ts";

const me = process.getuid!();
const NOW = Date.parse("2026-11-30T10:00:00Z");
const CI_UID = 502;
// The admin's uid: never the test's own user, which stands in for root and the service account.
const ADMIN_UID = me === 600 ? 601 : 600;
const VERSIONS = await Bun.file(join(import.meta.dir, "../versions.json")).text();
const EXAMPLE = await Bun.file(join(import.meta.dir, "./fixtures/box.json")).text();

type State = "fresh" | "mid-upgrade" | "upgraded" | "paused" | "ci-away" | "rolled-back";
type Caller = "admin" | "root";
const STATES: Record<State, string> = {
  fresh: "Fresh install of v3.0.0",
  "mid-upgrade": "Mid-upgrade from v2.6.1, its settings still root-only",
  upgraded: "Upgraded from v2.6.1 and proved",
  paused: "Paused",
  "ci-away": "Nobody logged in as the service account",
  "rolled-back": "After a rollback from 3.0.1 to 3.0.0",
};

// One row a command. exit: what it exits with, for every state and caller, or by caller, or by
// state and caller as "state/caller"; the most exact key wins.
type By<T> = T | Partial<Record<"*" | Caller | State | `${State}/${Caller}`, T>>;
interface Row {
  words: string[];
  exit: By<number>;
  note?: string;
  // A pattern a line of stdout must match; "" for none. Mid-upgrade, status is the detailed layout, which names each step.
  shows?: By<string>;
}

// The expectations: what each command should do. Exits: 0 ok, 1 failed or refused, 2 usage.
const TABLE: Row[] = [
  { words: [], exit: 0, note: "taskbox alone is status", shows: { "*": "● ", "mid-upgrade": "" } },
  { words: ["--version"], exit: 0 },
  { words: ["help"], exit: 0 },
  { words: ["status"], exit: 0, note: "the live screen's view, printed once", shows: { "*": "● ", "mid-upgrade": "" } },
  { words: ["status", "--detail"], exit: 0, note: "the detailed layout", shows: { "*": "Last job:", "mid-upgrade/admin": "" } },
  { words: ["status", "--json"], exit: 0 },
  { words: ["check"], shows: { "*": "^(All \\d+ checks passed|\\d+ of \\d+ failed)$", "mid-upgrade/admin": "" }, exit: { "*": 1, "mid-upgrade/admin": 0 }, note: "the fake box has no Tart, Tailscale or guard, so rows fail; an admin mid-upgrade runs no row until the upgrade has read the settings, so none fails" },
  { words: ["pause"], exit: 1, note: "the service account's, at the box; an admin and root are told so" },
  { words: ["resume"], exit: 1, note: "the service account's, at the box; an admin and root are told so" },
  { words: ["update", "--check"], exit: 0, note: "an admin's runs again through sudo, and gets root's answer" },
  { words: ["rollback", "--dry-run"], exit: { "*": 1, upgraded: 0 }, note: "says where it would go back to, or why it can't, and changes nothing: only the upgraded box keeps an install to go back to; after a rollback, 3.0.1 is kept but the box rolled back from it" },
  { words: ["rollback"], exit: 1, note: "with nowhere to go it refuses; else it asks its typed yes, answered no, and exits 1 as every typed yes answered no does; an admin's runs again through sudo" },
];

const pick = <T,>(by: By<T> | undefined, state: State, caller: Caller): T | undefined => {
  if (by === undefined || typeof by !== "object") return by;
  const m = by as Partial<Record<string, T>>;
  return m[`${state}/${caller}`] ?? m[state] ?? m[caller] ?? m["*"];
};

// Lines no person should see.
const BAD: [RegExp, string][] = [
  [/agents fix it/i, "says agents fix it"],
  [/^\s+at\s.+(\(|\s)\S+:\d+:\d+\)?$/m, "shows a stack trace"],
  [/\bundefined\b/, "says undefined"],
  [/\[object/, "says [object"],
];

// Lines of the Now / Did / Next record, which text never shows.
const RECORD: [RegExp, string][] = [
  [/Now:/, "shows a Now: line"],
  [/Did:/, "shows a Did: line"],
  [/Next: Nothing to do/, "says Next: Nothing to do"],
];

const V2_DOC = {
  org: "example-org", repo: "taskbox", releaseRepo: "taskbox-releases", publicRepo: "example-org/taskbox", project: "app",
  appId: 1234, runnerGroup: "taskbox", jobsFrom: "example-org/app", label: "taskbox-macos", runnerNamePrefix: "example-box",
  image: "ghcr.io/cirruslabs/macos-tahoe-base@sha256:" + "0".repeat(64), slots: 1, jobTimeoutMinutes: 55, vmMaxHours: 24,
  minFreeDiskGB: 60, vmCpus: 4, vmMemoryMB: 8192, remoteUser: "remote", screenSharingUsers: [], tailscaleTun: "utun99",
};

interface Box {
  root: string;
  service: string;
  ciIn: boolean;
  // Before each caller's runs: what that caller can't read, as on a box.
  forCaller?(c: Caller): void;
}

// A v3 install folder, linked from /opt/taskbox: its settings the example's, publicRepo set.
function v3(root: string, version: string, link = true): string {
  const p = paths(root, testBox());
  const dir = join(dirname(p.opt), `taskbox-${version}-abcdef`);
  mkdirSync(join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "app", "taskbox.json"), JSON.stringify({ ...JSON.parse(EXAMPLE), publicRepo: "example-org/taskbox-public" }));
  writeFileSync(join(dir, "app", "versions.json"), VERSIONS);
  writeFileSync(join(dir, "installed.json"), JSON.stringify({ commit: "c".repeat(40), tag: `v${version}`, pr: 2, title: `taskbox ${version}`, mergedAt: "2026-11-12T10:00:00Z", files: {} }));
  if (link) {
    rmSync(p.opt, { recursive: true, force: true });
    symlinkSync(`taskbox-${version}-abcdef`, p.opt);
  }
  return dir;
}

// Root's state folder, and the service account's copies for every reader, empty, as after an install.
function stateDir(root: string): string {
  const p = paths(root, testBox());
  const s = rootStateOf(p);
  mkdirSync(s.dir, { recursive: true, mode: 0o755 });
  chmodSync(s.dir, 0o755);
  mkdirSync(p.shared, { recursive: true, mode: 0o755 });
  chmodSync(p.shared, 0o755);
  return s.dir;
}

const control = (root: string, availability: string) =>
  writeFileSync(join(stateDir(root), "control.json"), `${JSON.stringify({ v: 1, availability, gen: 2, since: NOW - 3600_000, actor: "taskbox", ...(availability === "paused" ? { reason: "the person's own work" } : {}) })}\n`, { mode: 0o644 });

// v2.6.1 kept beside v3, as the hop leaves it, and the upgrade's journal with the steps done.
function hop(done: readonly string[], proved: boolean): Box {
  const root = tempRoot();
  const p = paths(root, testBox());
  const opt = dirname(p.opt);
  const v2 = join(opt, "taskbox-c7d2414aaaaa-AAAAAA");
  mkdirSync(join(v2, "app/src"), { recursive: true });
  writeFileSync(join(v2, "app/taskbox.json"), JSON.stringify(V2_DOC), { mode: 0o600 });
  writeFileSync(join(v2, "installed.json"), JSON.stringify({ tag: "v2.6.1", commit: "c".repeat(40) }));
  const to = v3(root, "3.0.0-rc.1");
  rmSync(join(to, "app/taskbox.json"));
  symlinkSync("taskbox-c7d2414aaaaa-AAAAAA", p.prev);
  const dir = stateDir(root);
  const j: Journal = { v: 1, tag: "v3.0.0-rc.1", to, back: v2, startedAt: NOW - 20 * 60_000, done: Object.fromEntries(done.map((s) => [s, NOW - 10 * 60_000])) };
  writeJournal(dir, j, { owner: me });
  mkdirSync(dirname(rollbackWatchPaths(p).file), { recursive: true });
  if (!proved) writeRollbackWatch(p, { v: 1, tag: "v3.0.0-rc.1", to, back: v2, placedAt: NOW - 20 * 60_000, deadline: NOW + 50 * 60_000 });
  if (proved) {
    mkdirSync(join(dir, "settings"), { recursive: true });
    writeV2Copy(p.app, convertV2(V2_DOC), { owner: me });
  }
  control(root, "active");
  return {
    root,
    service: "ci",
    ciIn: true,
    // v2.6.1's taskbox.json is root's at 0600: an admin can't read it until step 1 copies it.
    forCaller: (c) => chmodSync(join(v2, "app/taskbox.json"), proved || c === "root" ? 0o600 : 0o000),
  };
}

const BOXES: Record<State, () => Box> = {
  fresh: () => {
    const root = tempRoot();
    v3(root, "3.0.0");
    stateDir(root);
    return { root, service: "taskbox", ciIn: true };
  },
  "mid-upgrade": () => hop(["loop", "read", "keys"], false),
  upgraded: () => hop(STEPS, true),
  paused: () => {
    const root = tempRoot();
    v3(root, "3.0.0");
    control(root, "paused");
    return { root, service: "taskbox", ciIn: true };
  },
  "ci-away": () => {
    const root = tempRoot();
    v3(root, "3.0.0");
    control(root, "active");
    return { root, service: "taskbox", ciIn: false };
  },
  "rolled-back": () => {
    const root = tempRoot();
    const p = paths(root, testBox());
    // 3.0.1's record says the box rolled back from it, as the rollback op writes it.
    const st = statementFor("3.0.1");
    writeInstallRecord(v3(root, "3.0.1", false), { v: 1, version: "3.0.1", statement: statementText(st), signature: "sig", sha256: st.sha256, settingsCommit: null, at: NOW - 7200_000, by: "an admin", from: "3.0.0", ended: "rolled-back", why: "rolled back to 3.0.0" }, { rootUid: me });
    v3(root, "3.0.0");
    symlinkSync("taskbox-3.0.1-abcdef", p.prev);
    stateDir(root);
    control(root, "active");
    writeMarks(updateFiles(rootStateOf(p)).marks, { v: 1, bad: [{ version: "3.0.1", why: "the selftest failed", at: NOW - 3600_000 }], heldBelow: "3.0.1" } as never, { rootUid: me });
    return { root, service: "taskbox", ciIn: true };
  },
};

const CALLERS: Record<Caller, { uid: number; user: string; env: Record<string, string> }> = {
  admin: { uid: ADMIN_UID, user: "owner", env: { HOME: "/Users/owner" } },
  root: { uid: 0, user: "root", env: { SUDO_USER: "owner", HOME: "/var/root" } },
};

const LW = "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow";

function sysFor(b: Box): FakeSys {
  const sys = new FakeSys();
  sys.clock = NOW;
  // The service account's login window, unless it is logged out; the admin's own.
  sys.responders.push((cmd, args) => {
    if (cmd === "/bin/ps" && args[1] === "uid=,comm=") return { code: 0, stdout: `0 /sbin/launchd\n${ADMIN_UID} ${LW}\n${b.ciIn ? `${CI_UID} ${LW}\n` : ""}`, stderr: "" };
    if (cmd === "/usr/bin/dscl" && args.join(" ") === ". -list /Users UniqueID") return { code: 0, stdout: `root 0\nowner ${ADMIN_UID}\n${b.service} ${CI_UID}\n`, stderr: "" };
    if (cmd === "/usr/bin/id" && args[0] === "-u" && args[1] === b.service) return { code: 0, stdout: `${CI_UID}\n`, stderr: "" };
    return undefined;
  });
  quietBox(sys);
  fakeLaunchd(sys);
  sys.fallbacks.push((cmd, args) => (cmd === "/usr/sbin/dseditgroup" ? { code: args[3] === "owner" ? 0 : 67, stdout: "", stderr: "" } : undefined));
  // Anything else the fake box doesn't know: as a tool that isn't there.
  sys.fallbacks.push(() => ({ code: 127, stdout: "", stderr: "" }));
  // The public repo's releases: 3.0.1 and 3.0.0.
  sys.fetch = async (url) =>
    String(url).includes("/releases")
      ? new Response(JSON.stringify([
          { tag_name: "v3.0.1", draft: false, prerelease: false, published_at: "2026-11-28T10:00:00Z" },
          { tag_name: "v3.0.0", draft: false, prerelease: false, published_at: "2026-11-20T10:00:00Z" },
        ]))
      : new Response("not found", { status: 404 });
  return sys;
}

interface Run {
  state: State;
  caller: Caller;
  words: string[];
  code: number | "timed out";
  out: string[];
  err: string[];
  asked: string[];
  sudo: string[][];
  problems: string[];
}

const RUN_MS = 20_000;
async function runOne(b: Box, caller: Caller, words: string[]): Promise<Omit<Run, "state" | "problems">> {
  const who = CALLERS[caller];
  const sys = sysFor(b);
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const sudo: string[][] = [];
  const deps: CliDeps = {
    sys: () => sys,
    uid: who.uid,
    // The test's own user stands in for root and the service account as owners of their files.
    serviceUid: async () => me,
    env: who.env,
    tty: (a) => (sudo.push(a), 0),
    user: () => who.user,
    ask: async (q) => (asked.push(q), "no"),
    say: (l) => void out.push(l),
    err: (l) => void err.push(l),
    terminal: () => true,
    hostname: () => "taskbox-1.local",
    root: b.root,
    chown: () => {},
    rootUid: me,
  };
  let code: number | "timed out";
  try {
    code = await Promise.race([main(words, deps), new Promise<"timed out">((r) => setTimeout(() => r("timed out"), RUN_MS))]);
  } catch (e) {
    err.push(String((e as Error)?.stack ?? e));
    code = 70;
  }
  // The admin's run handed to sudo: root's run of the same words, as the person gets it, and its exit.
  const handed = sudo[0];
  if (caller === "admin" && handed) {
    b.forCaller?.("root");
    const r = await runOne(b, "root", handed.slice(handed.indexOf("--") + 2));
    b.forCaller?.("admin");
    out.push(...r.out);
    err.push(...r.err);
    asked.push(...r.asked);
    code = r.code;
  }
  // Paths as on a box: the temp root goes.
  const scrub = (l: string[]) => l.map((x) => x.split(b.root).join(""));
  return { caller, words, code, out: scrub(out), err: scrub(err), asked: scrub(asked), sudo };
}

function judge(r: Omit<Run, "problems">, row: Row): string[] {
  const problems: string[] = [];
  const text = [...r.out, ...r.err, ...r.asked].join("\n");
  for (const [re, what] of BAD) if (re.test(text)) problems.push(`${what}: ${text.split("\n").find((l) => re.test(l))!.trim().slice(0, 160)}`);
  const want = pick(row.exit, r.state, r.caller);
  if (r.code !== want) problems.push(`exits ${r.code}, and the table says ${want}`);
  const shows = pick(row.shows, r.state, r.caller);
  if (shows && !r.out.some((l) => new RegExp(shows).test(l))) problems.push(`no line matches ${shows}`);
  if (r.words.includes("--dry-run") && r.asked.length) problems.push("asks a question on a dry run");
  // The Now / Did / Next record is for --json only.
  if (!r.words.includes("--json")) for (const [re, what] of RECORD) if (re.test(text)) problems.push(`${what}: ${text.split("\n").find((l) => re.test(l))!.trim().slice(0, 160)}`);
  return problems;
}

const runs: Run[] = [];

describe("the basics, by an admin and by root, in each state", () => {
  for (const state of Object.keys(STATES) as State[]) {
    test(
      STATES[state],
      async () => {
        const b = BOXES[state]();
        for (const caller of Object.keys(CALLERS) as Caller[]) {
          b.forCaller?.(caller);
          for (const row of TABLE) {
            const r = { state, ...(await runOne(b, caller, row.words)) };
            runs.push({ ...r, problems: judge(r, row) });
          }
        }
        b.forCaller?.("root");
        const hard = runs.filter((r) => r.state === state && r.problems.length);
        expect(hard.map((r) => `${r.caller}: taskbox ${r.words.join(" ")}: ${r.problems.join("; ") || `exits ${r.code}`}`)).toEqual([]);
      },
      120_000,
    );
  }
});

afterAll(async () => {
  const file = process.env.BASICS_TRANSCRIPT;
  if (!file) return;
  const md: string[] = ["# taskbox basics", "", "Each command as an admin and as root, in each state, through main on a fake box. stdout, stderr and the exit of each.", ""];
  const failing = runs.filter((r) => r.problems.length);
  md.push("## Summary", "", `${runs.length} runs. ${failing.length} with problems.`, "");
  for (const r of failing) md.push(`- FAIL ${STATES[r.state]}, ${r.caller}: \`taskbox ${r.words.join(" ")}\`: ${r.problems.join("; ")}`);
  for (const state of Object.keys(STATES) as State[]) {
    md.push("", `## ${STATES[state]}`);
    for (const r of runs.filter((x) => x.state === state)) {
      md.push("", `### ${r.caller}: \`taskbox ${r.words.join(" ")}\``, "", `Exit: ${r.code}${r.problems.length ? `. FAIL: ${r.problems.join("; ")}` : ""}`);
      if (r.sudo.length) md.push("", `Runs again as: \`${r.sudo.map((a) => a.join(" ")).join("`, `")}\``);
      if (r.asked.length) md.push("", "Asked (answered no):", "", "```", ...r.asked, "```");
      md.push("", "stdout:", "", "```", ...(r.out.length ? r.out : ["(none)"]), "```");
      if (r.err.length) md.push("", "stderr:", "", "```", ...r.err, "```");
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${md.join("\n")}\n`);
});
