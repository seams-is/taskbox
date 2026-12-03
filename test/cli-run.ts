// Both CLIs run in the tests with stdout and stderr kept apart: the box's main on the fake box, as
// the service account, and the controller's dispatch paired with taskbox-1, a v3 stand-in.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CliDeps, main } from "../src/cli.ts";
import { paths } from "../src/config.ts";
import { writeConfig } from "../src/controller/home.ts";
import { dispatch } from "../src/controller/main.ts";
import { redraws, screenDraw } from "../src/help.ts";
import { ADDRESS, controllerConfig, deps as controllerDeps, INSTALL_ID, pairing, StandIn, World } from "./controller-fake.ts";
import { FakeSys } from "./fake.ts";
import { fakeLaunchd, quietBox, tempRoot, testBox } from "./helpers.ts";

const CI = process.getuid!();

function boxRoot(): string {
  const root = tempRoot();
  const p = paths(root, testBox());
  mkdirSync(p.app, { recursive: true });
  writeFileSync(join(p.app, "taskbox.json"), readFileSync(join(import.meta.dir, "./fixtures/box.json"), "utf8"));
  writeFileSync(join(p.app, "versions.json"), readFileSync(join(import.meta.dir, "../versions.json"), "utf8"));
  for (const f of [p.jobsFile, p.guardLog, p.guardState]) mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  writeFileSync(p.installed, JSON.stringify({ commit: "c0ffee0c0ffee0c0ffee0c0ffee0c0ffee0c0ff", tag: "v3.0.0-rc.1", pr: 2, title: "feat: install the box", mergedAt: "2026-11-12T10:00:00Z", files: {} }));
  return root;
}

export type Out = { code: number; out: string[]; err: string[]; asked: string[] };

// The box's main as the service account, with stdout and stderr kept apart. No terminal for -w.
export async function atBox(argv: string[], o: { terminal?: boolean; redraws?: boolean; before?: (root: string, sys: FakeSys) => void } = {}): Promise<Out> {
  const sys = new FakeSys();
  quietBox(sys);
  fakeLaunchd(sys);
  sys.fallbacks.push(() => ({ code: 1, stdout: "", stderr: "" }));
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const root = boxRoot();
  o.before?.(root, sys);
  const deps: CliDeps = {
    sys: () => sys,
    uid: CI,
    serviceUid: async () => CI,
    env: { HOME: "/Users/ci" },
    tty: () => 0,
    user: () => "ci",
    ask: async (q) => (asked.push(q), "yes"),
    say: (l) => out.push(l),
    err: (l) => err.push(l),
    terminal: () => o.terminal ?? true,
    redraws: () => o.redraws ?? false,
    watchRounds: 2,
    hostname: () => "taskbox-1.local",
    root,
    chown: () => {},
    rootUid: CI,
  };
  const code = await main(argv, deps);
  return { code, out, err, asked };
}

// The controller's dispatch, paired with taskbox-1, a v3 box. -w draws as it would off a terminal.
export async function atController(argv: string[]): Promise<Out> {
  const w = new World();
  w.standIns[ADDRESS] = new StandIn(INSTALL_ID);
  const d = controllerDeps(w);
  writeConfig(d.home, controllerConfig([pairing()]));
  const out: string[] = [];
  const err: string[] = [];
  const draw = screenDraw(redraws(false, "xterm-256color"), (l) => out.push(l));
  const code = await dispatch(d, argv, { out: (l) => out.push(l), err: (l) => err.push(l), draw, rounds: 2 });
  return { code, out, err, asked: [] };
}

