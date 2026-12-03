// taskbox on the controller: box commands go through forward.ts with --box.
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { type CommandSpec, closest, didYouMean, EXIT, expand, type GlobalFlag, parse } from "../command.ts";
import { answerFront, emit, front, type HelpSet, hintOf, redraws, screenDraw, textSinks, withStatus } from "../help.ts";
import { realClock } from "../clock.ts";
import { envelope } from "../envelope.ts";
import { registry } from "../registry.ts";
import { verifyRelease, verifySigned } from "../release.ts";
import { check } from "./check.ts";
import { grouped, makeKey } from "./signer.ts";
import { isKeyFlow, keyMain, trustingPhase } from "./keyflows.ts";
import { notifyOnce, postArgv } from "./notify.ts";
import { ownerScreen } from "./screen.ts";
import { agentShellArgv, fix, setup } from "./setup.ts";
import { eventLine, readEvents } from "./events.ts";
import { asciiJson, forward } from "./forward.ts";
import { agentProblem, findBox, GITHUB_NAME, home, NAME, ownVersion, REPO, writePrivateFile } from "./home.ts";
import { readLines, serve } from "./mcp.ts";
import { AFTER, boxRemove, boxUse, pair } from "./pair.ts";
import { boxInstall, HOST } from "./boxinstall.ts";
import { connectScreen, screenAct } from "./screenshare.ts";
import { selfTrials } from "./trials.ts";
import { configOrStop, connectBox, type Deps, isStop, tailnetOrStop } from "./reach.ts";
import { ENV, realRun } from "./run.ts";
import { footer, header, isHeader, type Screen } from "./screens.ts";
import { readSaved } from "./saved.ts";
import { rollback, update, type UpdateDeps, updateNote } from "./update.ts";
import { HOME_VAR as SIGN_HOME_VAR, SIGN_ROOT } from "../release/signroot.ts";
import { SOURCE_TREE } from "../self.ts";
import { common, controller } from "../copy/index.ts";
import { controllerTui, opens } from "../tui/sources.ts";

// ssh-keygen for verifyRelease: full path, fixed environment, the statement as its whole input.
export const keygen = {
  run: async (cmd: string, args: string[], opts?: { stdin?: string | Uint8Array; timeoutMs?: number }) => {
    const stdin = typeof opts?.stdin === "string" ? new TextEncoder().encode(opts.stdin) : opts?.stdin;
    const r = await realRun([cmd, ...args], { limitMs: opts?.timeoutMs ?? 20_000, maxBytes: 64_000, stdin });
    return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
  },
};

const NAME_WORD = { name: "NAME", min: 1, max: 1, check: (v: string) => NAME.test(v) };
const spec = (path: string[], summary: string, o: Partial<CommandSpec> = {}): CommandSpec => ({ path, summary, who: ["owner"], ...o });

export const CONTROLLER: CommandSpec[] = [
  spec(["box", "add"], controller.specBoxAdd, { args: { name: "NAME", min: 0, max: 1, check: NAME_WORD.check }, options: [{ name: "--agent", value: "ACCOUNT", check: (v) => agentProblem(v) === undefined }], flags: ["yes"] }),
  spec(["box", "list"], controller.specBoxList, { flags: ["json"] }),
  spec(["box", "show"], controller.specBoxShow, { args: NAME_WORD, flags: ["json"] }),
  spec(["box", "use"], controller.specBoxUse, { args: NAME_WORD }),
  spec(["box", "remove"], controller.specBoxRemove, { args: NAME_WORD }),
  spec(["box", "install"], controller.specBoxInstall, { args: { name: "ADMIN@HOST", min: 1, max: 1, check: (v) => HOST.test(v) }, options: [{ name: "--settings", value: "REPO", check: (v) => REPO.test(v) }], flags: ["json"] }),
  spec(["self", "update"], controller.specSelfUpdate, { options: [{ name: "--check" }, { name: "--to", value: "VERSION" }, { name: "--auto" }], flags: ["json"] }),
  spec(["self", "rollback"], controller.specSelfRollback),
  spec(["self", "check"], controller.specSelfCheck, { flags: ["json"], options: [{ name: "--fix" }] }),
  spec(["self", "events"], controller.specSelfEvents, { flags: ["since", "json"] }),
  spec(["self", "trials"], controller.specSelfTrials, { flags: ["json"] }),
  spec(["sign"], controller.specSign, { args: { name: "VERSION", min: 0, max: 1, check: (v) => /^v?\d{1,4}\.\d{1,4}\.\d{1,4}(-rc\.[1-9]\d{0,3})?$/.test(v) }, options: [{ name: "--fingerprint" }, { name: "--force" }, { name: "--install" }, { name: "--into", value: "DIR", check: (v) => v.startsWith("/") && v.length < 1000 }, { name: "--key", value: "FILE" }, { name: "--repo", value: "OWNER/NAME", check: (v) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(v) }, { name: "--revoke" }, { name: "--setup-key" }] }),
  spec(["self", "setup"], controller.specSelfSetup),
  spec(["agent", "shell"], controller.specAgentShell),
  spec(["notify"], controller.specNotify, { internal: true, options: [{ name: "--post" }] }),
  spec(["mcp"], controller.specMcp, { internal: true }),
  spec(["install"], controller.specInstall, { internal: true, options: [{ name: "--from", value: "REPO" }, { name: "--bootstrap", value: "FOLDER" }] }),
];

export function controllerHelpSet(): HelpSet {
  const box = registry().filter((s) => !s.internal);
  return {
    where: "controller",
    groups: [
      { title: controller.helpOnThisController, specs: CONTROLLER.filter((s) => !s.internal) },
      { title: controller.helpOnABox, specs: box.filter((s) => s.shell && !s.root) },
      { title: controller.helpAtTheBoxOnly, specs: box.filter((s) => !s.shell || s.root) },
    ],
    all: [...CONTROLLER, ...registry()],
  };
}

const sinceMs = (v: string | true | undefined, now: number): number | undefined => {
  if (typeof v !== "string") return 0;
  const m = /^([1-9]\d{0,5})([smhd])$/.exec(v);
  if (m) return now - Number(m[1]) * { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 }[m[2] as "s"];
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
};

async function boxList(d: Deps): Promise<Screen & { result?: Record<string, unknown> }> {
  const c = configOrStop(d);
  if (isStop(c)) return { lines: [header(null, d.version), c.stop, ...footer(controller.boxNotPairedDid, controller.nothingChanged, c.next)], code: 1 };
  const ts = await tailnetOrStop(d);
  const rows = await Promise.all(
    c.config.boxes.map(async (b) => {
      const h = isStop(ts) ? ts : await connectBox(d, b, ts.state);
      return { name: b.name, node: b.node, installId: b.installId, agent: b.agent, default: c.config.default === b.node, release: isStop(h) ? null : h.hello.release, reachable: !isStop(h), why: isStop(h) ? h.stop : null };
    }),
  );
  const lines = [header(rows.map((r) => r.name), d.version), ...(rows.length ? rows.map((r) => controller.boxListRow(r.name, r.default ? controller.boxListDefaultMark : "", r.node, r.installId.slice(0, 8), r.agent, r.reachable ? controller.boxListReachable(r.release ?? controller.boxListReleaseUnknown) : controller.boxListNotReached(r.why ?? ""))) : [controller.boxListNone])];
  return { lines: [...lines, ...footer(controller.boxListPaired(rows.length), controller.boxListDid, rows.length ? controller.nothingToDo : controller.boxListNextAdd)], code: 0, result: { boxes: rows.map(({ why: _w, ...r }) => r) } };
}

function boxShow(d: Deps, sel: string): Screen & { result?: Record<string, unknown> } {
  const c = configOrStop(d);
  if (isStop(c)) return { lines: [header(null, d.version), c.stop, ...footer(controller.boxNotPairedDid, controller.nothingChanged, c.next)], code: 1 };
  const b = findBox(c.config, sel);
  if (!b) return { lines: [header(null, d.version), controller.boxShowNoBox(sel), ...footer(controller.boxShowNothingRead, controller.nothingChanged, controller.boxShowNextList)], code: 1 };
  const last = readSaved(d.home)?.boxes.find((x) => x.node === b.node);
  const lines = [header(b.name, d.version), controller.boxShowTailscaleId(b.node), controller.boxShowInstallId(b.installId), controller.boxShowAgent(b.agent), controller.boxShowPaired(new Date(b.pairedAt).toISOString().slice(0, 16).replace("T", " ")), controller.boxShowDefault(c.config.default === b.node), last ? controller.boxShowLastStatus(last.reached ? (last.state ?? controller.boxShowStateUnknown) : controller.boxShowNotReached, new Date(last.at).toISOString().slice(11, 16)) : controller.boxShowLastNone];
  return { lines: [...lines, ...footer(controller.boxShowPairedFooter(b.name), controller.boxShowDid, controller.boxShowNextStatus(b.name))], code: 0, result: { name: b.name, node: b.node, installId: b.installId, agent: b.agent, pairedAt: b.pairedAt, default: c.config.default === b.node, last: last ? { at: last.at, reached: last.reached, state: last.state } : null } };
}

async function boxAdd(d: UpdateDeps, args: string[], opts: Record<string, unknown>, yes: boolean, io: { out: (l: string) => void; draw: (l: string[]) => void }): Promise<number> {
  const p = await pair(d, { name: args[0], agent: typeof opts.agent === "string" ? opts.agent : undefined, yes });
  if (!("box" in p)) {
    for (const l of p.lines) io.out(l);
    return p.code;
  }
  // key: the approver key, made once with Touch ID. The box pins its fingerprint at its own screen; nothing is pinned from this controller's word.
  io.out(controller.boxAddKeyIntro);
  const k = await makeKey({ run: d.run, home: d.home, uid: d.uid ?? -1, say: io.out, ask: d.ask, tty: d.tty });
  if ("why" in k) {
    io.out(controller.boxAddKeyFailed(k.why));
  } else {
    io.out(controller.boxAddApproverKey(grouped(k.fingerprint)));
    io.out(controller.boxAddTrusting(p.box.name));
    await trustingPhase(d, p.box.name, k.key, io.out);
  }
  let exit = 0;
  let ran = 0;
  for (const step of AFTER) {
    io.out(controller.boxAddStep(step.phase, step.argv.join(" "), p.box.name));
    ran++;
    if ((await forward(d, [...step.argv, "--box", p.box.name], io)) !== 0) exit = 1;
  }
  for (const l of footer(controller.boxAddPairedWith(p.box.name), p.fresh ? controller.boxAddPairedWith(p.box.name) : ran ? controller.boxAddReadAgain : controller.nothingChanged, exit ? controller.boxAddFixFirstFail : controller.nothingToDo)) io.out(l);
  return exit ? EXIT.failed : EXIT.ok;
}

export interface Io {
  out: (line: string) => void;
  draw: (lines: string[]) => void;
  err?: (line: string) => void;
  rounds?: number;
  keys?: AsyncIterator<string>;
}

export interface More {
  user: string;
  term(argv: string[]): Promise<number>;
  exists(path: string): boolean;
}

export async function asOneEnvelope(d: Deps, command: string, io: Io, flow: (jio: Io) => Promise<number>): Promise<number> {
  const lines: string[] = [];
  let fromBox: Record<string, unknown> | null = null;
  const err = io.err ?? (() => {});
  const jio: Io = {
    out: (l) => {
      if (l.startsWith('{"answers":')) {
        try {
          const e = JSON.parse(l) as { result?: unknown };
          fromBox = e.result && typeof e.result === "object" ? (e.result as Record<string, unknown>) : null;
          return;
        } catch {}
      }
      lines.push(l);
      err(l);
    },
    draw: (ls) => ls.forEach(err),
    ...(io.rounds !== undefined ? { rounds: io.rounds } : {}),
  };
  const code = await flow(jio);
  const last = lines.findLast((l) => l.trim() !== "" && !l.startsWith(common.nextLabel)) ?? "";
  io.out(asciiJson(envelope({ command, box: null, at: d.now(), exit: code, lines, result: { box: fromBox }, error: code ? { code: code === EXIT.usage ? "usage" : code === EXIT.denied ? "denied" : "failed", message: last.slice(0, 120) || controller.envelopeItStopped, fix: lines.find((l) => l.startsWith(common.nextLabel))?.slice(common.nextLabel.length) ?? null, who: null } : null })));
  return code;
}

const own = (d: Deps, command: string, s: Screen & { result?: Record<string, unknown> }) => asciiJson(envelope({ command, box: null, at: d.now(), exit: s.code, lines: s.lines, result: s.result ?? {} }));

// taskbox status as the live screen shows it: every machine, or the one named by NAME or --box. --json, --detail
// and anything else go to the box as typed.
export function statusWords(argv: readonly string[]): { only?: string; watch: boolean } | undefined {
  if (argv[0] !== "status") return undefined;
  let only: string | undefined;
  let watch = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-w" || a === "--watch") watch = true;
    else if (a === "-q" || a === "--quiet" || a === "--no-input") continue;
    else if (only === undefined && a === "--box" && argv[i + 1] !== undefined && NAME.test(argv[i + 1]!)) only = argv[++i];
    else if (only === undefined && !a.startsWith("-") && NAME.test(a)) only = a;
    else return undefined;
  }
  return { ...(only !== undefined && only !== "all" ? { only } : {}), watch };
}

export async function dispatch(d: UpdateDeps & Partial<More>, typed: string[], outer: Io): Promise<number> {
  const answered = answerFront(typed, controllerHelpSet, () => d.version, d.now(), outer.out, outer.err ?? outer.out);
  if (answered !== undefined) return answered;
  if (!typed.length) return ownerScreen(d, outer);
  const argv = withStatus(expand(typed));
  const cutAt = argv.indexOf("--");
  const flagWords = cutAt < 0 ? argv : argv.slice(0, cutAt);
  const jsonAsked = flagWords.includes("--json");
  if (flagWords.includes("--no-input")) d = { ...d, ask: async () => "", tty: false };
  const sinks = textSinks(outer.out, outer.err ?? outer.out, { quiet: flagWords.includes("-q") || flagWords.includes("--quiet"), drop: isHeader });
  const io: Io = jsonAsked ? outer : { ...outer, ...sinks };
  const errOut = io.err ?? io.out;
  const print = (s: Screen) => {
    if (s.code === EXIT.usage) for (const l of s.lines) errOut(l);
    else emit(s.lines, s.code, io.out, errOut);
    return s.code;
  };
  const known = [...new Set([...CONTROLLER, ...registry()].map((s) => s.path[0]!))];
  if (!known.includes(argv[0]!)) {
    const line = controller.noCommand(argv[0]!.replace(/[^\x20-\x7e]/g, "").slice(0, 40));
    const near = closest(argv[0]!, [...new Set([...CONTROLLER, ...registry()].filter((s) => !s.internal).map((s) => s.path[0]!))]);
    const hint = didYouMean(near && controller.didYouMeanCommand(near));
    if (jsonAsked) io.out(asciiJson(envelope({ command: "error", box: null, at: d.now(), exit: EXIT.usage, lines: [line, hint], error: { code: "usage", message: line, fix: null, who: null } })));
    else for (const l of [line, hint]) errOut(l);
    return EXIT.usage;
  }
  if (argv[0] === "agent" && argv[1] === "shell") {
    const cut = argv.indexOf("--");
    if ((cut < 0 ? argv.length : cut) !== 2) return errOut(controller.agentShellTakes), EXIT.usage;
    if (!d.term) return errOut(controller.agentShellNeedsTerminal), EXIT.usage;
    return d.term(agentShellArgv(cut < 0 ? [] : argv.slice(cut + 1)));
  }
  if (isKeyFlow(argv)) return keyMain(d, argv, io);
  if (argv[0] === "connect" && argv[1] === "github" && !argv.includes("--help")) {
    const { connectFromController } = await import("./connect.ts");
    if (!argv.includes("--json")) return connectFromController(d, argv, io.out);
    return asOneEnvelope(d, "connect.github", io, (jio) => connectFromController(d, argv, jio.out));
  }
  if (argv[0] === "workspace" && argv[1] === "connect" && argv.includes("--screen") && !argv.includes("--help")) {
    const p = parse(registry(), argv);
    if (!p.ok) return errOut(p.line), errOut(hintOf(p)), EXIT.usage;
    const box = typeof p.flags.box === "string" ? p.flags.box : undefined;
    if (!argv.includes("--json")) return connectScreen(d, p.args[0]!, box, io.out);
    return asOneEnvelope(d, "workspace.connect", io, (jio) => connectScreen(d, p.args[0]!, box, jio.out));
  }
  if (argv[0] === "workspace" && argv[1] === "screen" && !argv.includes("--help")) {
    const p = parse(registry(), argv);
    if (!p.ok) return io.out(p.line), io.out(p.usage ?? controller.typeHelp), EXIT.usage;
    const box = typeof p.flags.box === "string" ? p.flags.box : undefined;
    const run = (o: (l: string) => void) => screenAct(d, p.args[0]!, p.args.slice(1), p.opts.double === true, box, o);
    return argv.includes("--json") ? asOneEnvelope(d, "workspace.screen", io, (jio) => run(jio.out)) : run(io.out);
  }
  const view = statusWords(argv);
  if (view) {
    const { controllerSource, printStatus } = await import("../tui/sources.ts");
    const { colourOn } = await import("../ui/print.ts");
    const { WATCH_MS } = await import("./forward.ts");
    const quiet = { ...d, out: () => {}, ask: async () => "" };
    const draw = { lines: outer.draw, footer: controller.forwardWatchFooter, everyMs: WATCH_MS, sleep: (ms: number) => d.sleep(ms), ...(outer.rounds !== undefined ? { rounds: outer.rounds } : {}) };
    // A box by its name or its Tailscale ID.
    const { readConfig } = await import("./home.ts");
    const c = view.only === undefined ? undefined : readConfig(d.home);
    const only = view.only === undefined ? undefined : ((c?.ok ? findBox(c.config, view.only)?.name : undefined) ?? view.only);
    const o = { colour: colourOn(redraws(process.stdout.isTTY, process.env.TERM), process.env), say: io.out, now: () => d.now(), ...(only !== undefined ? { only } : {}), ...(view.watch ? { draw } : {}) };
    return printStatus(await controllerSource(quiet), o);
  }
  const mine = CONTROLLER.some((s) => s.path.every((w, i) => argv[i] === w)) || (CONTROLLER.some((s) => s.path[0] === argv[0]) && !registry().some((s) => s.path[0] === argv[0]));
  if (!mine && argv[0] === "diagnose" && !argv.includes("--help") && !argv.includes("-h")) {
    const { diagnoseFromController } = await import("./diagnose.ts");
    return diagnoseFromController(d, argv, io);
  }
  if (!mine) return forward(d, argv, io);
  const p = parse(CONTROLLER, argv);
  const json = p.ok && p.flags.json === true;
  if (!p.ok) {
    for (const l of [p.line, hintOf(p)]) errOut(l);
    return EXIT.usage;
  }
  if (p.flags.box !== undefined) {
    errOut(controller.takesNoBox(p.spec.path.join(" ")));
    return EXIT.usage;
  }
  const f = (g: GlobalFlag) => p.flags[g];
  const key = p.path.join(" ");
  const answer = (s: Screen & { result?: Record<string, unknown> }) => (json ? (io.out(own(d, p.path.join("."), s)), s.code) : print(s));
  switch (key) {
    case "box add":
      return boxAdd(d, p.args, p.opts, f("yes") === true, io);
    case "box list":
      return answer(await boxList(d));
    case "box show":
      return answer(boxShow(d, p.args[0]!));
    case "box use":
      return print(boxUse(d, p.args[0]!));
    case "box remove":
      return print(await boxRemove(d, p.args[0]!));
    case "box install": {
      const settings = typeof p.opts.settings === "string" ? p.opts.settings : undefined;
      const after = async (name: string, out: (l: string) => void) => {
        const added = await boxAdd(d, [name], {}, false, { ...io, out });
        if (added !== EXIT.ok) return added;
        const { connectFromController } = await import("./connect.ts");
        return connectFromController(d, ["connect", "github", "--box", name], out);
      };
      const bd = { ...d, after };
      if (!json) return boxInstall(bd, p.args[0]!, settings, io.out);
      return asOneEnvelope(d, "box.install", io, (jio) => boxInstall(bd, p.args[0]!, settings, jio.out));
    }
    case "self trials": {
      const t = await selfTrials(d, json, io.out);
      if (json) io.out(own(d, "self.trials", { lines: t.lines, code: t.code, result: t.result }));
      return t.code;
    }
    case "self update":
      return answer(await update(d, { tag: typeof p.opts.to === "string" ? (p.opts.to.startsWith("v") ? p.opts.to : `v${p.opts.to}`) : undefined, check: p.opts.check === true, auto: p.opts.auto === true }));
    case "self rollback":
      return print(await rollback(d));
    case "self check":
      const sd = d.term && d.user && d.exists ? { run: d.run, home: d.home, user: d.user, uid: d.uid ?? -1, userHome: d.userHome, term: d.term, exists: d.exists, say: io.out, ask: d.ask } : undefined;
      if (p.opts.fix) return sd ? fix(sd, d.ask, d.tty) : (errOut(controller.selfCheckFixNeedsTerminal), EXIT.usage);
      return answer(await check(d, sd));
    case "self events": {
      const since = sinceMs(f("since"), d.now());
      if (since === undefined) return errOut(controller.sinceTakes), EXIT.usage;
      const list = readEvents(d.home, since);
      if (json) for (const e of list) io.out(JSON.stringify(e));
      else for (const l of list.length ? list.map(eventLine) : [controller.eventsNone]) io.out(l);
      return EXIT.ok;
    }
    case "sign":
      return signCommand(d, p.args[0], p.opts, io);
    case "self setup": {
      if (!d.term || !d.user || !d.exists) return errOut(controller.selfSetupNeedsTerminal), EXIT.usage;
      return setup({ run: d.run, home: d.home, user: d.user, uid: d.uid ?? -1, userHome: d.userHome, term: d.term, exists: d.exists, say: io.out, ask: d.ask }, d.ask, d.tty);
    }
    case "notify": {
      const notes = await notifyOnce(d);
      for (const n of notes) {
        if (p.opts.post) await d.run(postArgv(n), { limitMs: 10_000, maxBytes: 4_000 });
        else io.out(asciiJson(n));
      }
      return EXIT.ok;
    }
    case "install": {
      const from = /^([^/]+)\/([^/]+)$/.exec(typeof p.opts.from === "string" ? p.opts.from : "");
      const boot = p.opts.bootstrap;
      if (!from || !GITHUB_NAME.test(from[1]!) || !GITHUB_NAME.test(from[2]!) || typeof boot !== "string" || !boot.startsWith("/")) return print({ lines: [header(null, d.version), controller.installTypeScript, ...footer(controller.nothingChanged, controller.nothingChanged, controller.nothingToDo)], code: 1 });
      return print(await update(d, { first: { from: { owner: from[1]!, repo: from[2]! }, bootstrap: boot, path: process.env.TASKBOX_USER_PATH ?? "" } }));
    }
    default:
      errOut(controller.runsOnlyFromClaudeCode(key));
      return EXIT.usage;
  }
}

export interface SignEnv {
  root: string;
  uid: number;
  here: string;
  argv: string[];
  pwd?: string;
  elevate: string[];
  ghPaths: string[];
  fidoPaths: string[];
  handOver(argv: string[]): Promise<number>;
}
const APP_HERE = SOURCE_TREE ?? "";
export async function realSignEnv(): Promise<SignEnv> {
  const { FIDO_KEYGEN, SIGN_ROOT } = await import("../release/signroot.ts");
  const { GH } = await import("../release/sign.ts");
  return {
    root: SIGN_ROOT,
    uid: 0,
    here: APP_HERE,
    argv: process.argv.slice(2),
    ...(process.env.PWD?.startsWith("/") ? { pwd: process.env.PWD } : {}),
    elevate: ["/usr/bin/sudo"],
    ghPaths: GH,
    fidoPaths: FIDO_KEYGEN,
    handOver: (argv) => Bun.spawn(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
  };
}

// taskbox sign: everything but --fingerprint and --install runs from the root-owned install only, after it checks itself (signroot.ts),
// so no process of this user can change what is shown and signed.
export async function signCommand(d: UpdateDeps, version: string | undefined, opts: Record<string, unknown>, io: { out(l: string): void }, env?: SignEnv): Promise<number> {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { enclaveSigner, fidoSigner, fingerprints, revokeTransition, sign } = await import("../release/sign.ts");
  const { installProblem, installSigner, layout } = await import("../release/signroot.ts");
  const { FIDO_HANDLE, setupKey } = await import("../release/setupkey.ts");
  const { RELEASE_APP, blobApplication, signerFingerprint, signerLines } = await import("../release.ts");
  const { readPin } = await import("./signers.ts");
  const e = env ?? (await realSignEnv());
  if (opts.fingerprint === true) {
    // This controller's own pin only, never a release's signers file.
    const pin = readPin(d.home);
    for (const l of typeof pin === "string" ? [controller.signNoKeyPinned] : fingerprints(pin.pinned)) io.out(l);
    return EXIT.ok;
  }
  const L = layout(e.root);
  const installArgs = { root: e.root, uid: e.uid, elevate: e.elevate, ghPaths: e.ghPaths, fidoPaths: e.fidoPaths, here: e.here, ...(typeof opts.repo === "string" ? { repo: opts.repo } : {}) };
  if (opts.install === true) return installSigner({ ...d, out: io.out }, installArgs);
  if (e.here !== L.app) {
    if (!existsSync(L.wrapper)) {
      if (opts["setup-key"] !== true) return io.out(controller.signNoInstall(e.root)), EXIT.failed;
      const code = await installSigner({ ...d, out: io.out }, installArgs);
      if (code !== 0) return code;
    }
    // The install runs from /, so a key named from here is named in full.
    const argv = e.argv.map((w, i) => (e.argv[i - 1] === "--key" && !w.startsWith("/") && e.pwd ? join(e.pwd, w) : w));
    const words = opts["setup-key"] === true && typeof opts.into !== "string" && e.pwd ? [...argv, "--into", e.pwd] : argv;
    return e.handOver([L.wrapper, ...words]);
  }
  if (!version) return io.out(controller.signTakesVersion), EXIT.usage;
  const work = join(d.home.dir, "sign");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const checked = await installProblem(e.root, e.uid, d.signed, work);
  if ("why" in checked) return io.out(controller.signWontRun(e.root, checked.why)), EXIT.failed;
  const repo = checked.record.repo;
  if (typeof opts.repo === "string" && opts.repo !== repo) return io.out(controller.signRepoOnly(repo)), EXIT.usage;
  const keyDir = join(d.home.dir, "release-key");
  const fido = existsSync(L.keygen) ? (key: string) => fidoSigner({ keygen: L.keygen, helper: L.helper, lib: L.lib }, key) : undefined;
  const pin = readPin(d.home);
  const pinned = typeof pin === "string" ? "" : pin.pinned;
  const appOf = (pubFile: string) => {
    const b = /^\S+ ([A-Za-z0-9+/]+={0,2})/.exec(existsSync(pubFile) ? readFileSync(pubFile, "utf8") : "")?.[1];
    return b ? { app: blobApplication(Buffer.from(b, "base64")), line: `taskbox-release namespaces="taskbox-release" sk-ecdsa-sha2-nistp256@openssh.com ${b}` } : undefined;
  };
  if (opts["setup-key"] === true) {
    if (!fido) return io.out(controller.signSecurityKeyNeedsOpenssh), EXIT.failed;
    if (typeof pin === "string") return io.out(pin), EXIT.failed;
    if (typeof opts.into !== "string") return io.out(controller.signSetupKeyNeedsInto), EXIT.usage;
    const today = new Date(d.now()).toISOString().slice(0, 10);
    mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    return setupKey({ run: d.run, keygen: fido(join(keyDir, FIDO_HANDLE)).argv, keyDir, oldSigner: enclaveSigner(join(keyDir, "id_ecdsa_sk_rk")), newSigner: fido(join(keyDir, FIDO_HANDLE)), pinned, into: opts.into, version: version.replace(/^v/, ""), force: opts.force === true, work, ask: d.ask, out: io.out, tty: d.tty, signed: d.signed, today });
  }
  const ykPinned = (() => {
    const k = appOf(join(keyDir, `${FIDO_HANDLE}.pub`));
    return !!k && k.app === RELEASE_APP && signerLines(pinned).some((l) => signerFingerprint(l) === signerFingerprint(k.line));
  })();
  // --key, else the file named last time, else the key taskbox made; asked for once, and kept after it signs.
  const made = join(keyDir, ykPinned ? FIDO_HANDLE : "id_ecdsa_sk_rk");
  const keptAt = join(d.home.dir, "release-key-path");
  const kept = (() => {
    try {
      const p = readFileSync(keptAt, "utf8").trim();
      return p.startsWith("/") ? p : undefined;
    } catch {
      return undefined;
    }
  })();
  let key = typeof opts.key === "string" ? opts.key : kept && existsSync(kept) ? kept : existsSync(made) ? made : undefined;
  if (!key && d.tty) key = (await d.ask(controller.signAskKey)).trim() || undefined;
  if (!key || !key.startsWith("/") || !existsSync(key)) return io.out(controller.signNoKeyAt(key ?? made)), EXIT.failed;
  const onKey = appOf(`${key}.pub`)?.app === RELEASE_APP;
  if (onKey && !fido) return io.out(controller.signKeyOnSecurityKey), EXIT.failed;
  const signer = onKey ? fido!(key) : enclaveSigner(key);
  const t = await d.run([L.gh, "auth", "token"], { limitMs: 30_000, maxBytes: 8_000, env: { HOME: d.userHome } });
  const token = t.stdout.trim();
  if (t.code !== 0 || !/^[A-Za-z0-9_]{20,255}$/.test(token)) return io.out(controller.signNoGhSession), EXIT.failed;
  const ghDir = mkdtempSync(join(work, "gh-"));
  try {
    const sd = { run: d.run, gh: L.gh, ghEnv: { GH_TOKEN: token, GH_CONFIG_DIR: ghDir, HOME: ghDir }, signer, repo, work, ask: d.ask, out: io.out, tty: d.tty };
    const code = opts.revoke === true ? await revokeTransition(sd, version) : await sign(sd, version.replace(/^v/, ""));
    if (code === 0 && key !== made && key !== kept) writePrivateFile(keptAt, `${key}\n`);
    return code;
  } finally {
    rmSync(ghDir, { recursive: true, force: true });
  }
}

export function realDeps(): UpdateDeps {
  // bun runs with an empty HOME from the root-owned install; the wrapper names the signing user's (release/signroot.ts).
  const signHome = process.env[SIGN_HOME_VAR];
  const userHome = APP_HERE === join(SIGN_ROOT, "app") && signHome?.startsWith("/") ? signHome : homedir();
  const h = home(userHome);
  let lines: AsyncIterator<string> | undefined;
  return {
    run: realRun,
    home: h,
    version: ownVersion(h),
    now: () => realClock.now(),
    sleep: (ms) => realClock.sleep(ms),
    out: (l) => console.log(l),
    ask: async (prompt) => {
      process.stdout.write(prompt);
      lines ??= createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
      const next = await lines.next();
      if (next.done) process.stdout.write("\n");
      return next.done ? "" : next.value;
    },
    userHome,
    tty: process.stdin.isTTY === true,
    fetch: (url, init) => fetch(url, init),
    verify: (o) => verifyRelease(keygen, o),
    signed: (o) => verifySigned(keygen, o),
    arch: process.arch,
    uid: process.getuid?.() ?? -1,
  };
}

const FOLLOWS: Record<string, string> = {
  drain: controller.followsResume,
  stop: controller.followsStart,
  update: controller.followsOpCancel,
  rollback: controller.followsOpCancel,
  "connect github": controller.followsOpCancel,
  "key rotate": controller.followsOpCancel,
  "tool refresh": controller.followsOpCancel,
  "image pull": controller.followsOpCancel,
  "selftest run": controller.followsOpCancel,
  "box add": "",
};

export function interrupted(argv: readonly string[]): { line: string; exit: number } | undefined {
  if (!argv.length) return { line: "", exit: EXIT.ok };
  if (argv.includes("--detach")) return undefined;
  const path = argv.slice(0, 2).join(" ");
  const verb = path in FOLLOWS ? path : argv[0]!;
  const watches = argv.some((a) => ["-w", "--watch", "-f", "--follow"].includes(a));
  if (!(verb in FOLLOWS) && !watches) return undefined;
  const plain = argv.every((a) => /^[A-Za-z0-9][\w@.:/=-]{0,80}$|^-{1,2}[a-z-]{1,20}$/.test(a));
  const again = plain ? controller.stoppedAgainCommand(argv.join(" ")) : controller.stoppedAgainSame;
  const at = argv.indexOf("--box");
  const box = plain && at >= 0 && argv[at + 1] ? controller.stoppedBoxFlag(argv[at + 1]!) : "";
  const id = argv[0] === "op" && argv[1] === "show" && plain ? argv[2] : undefined;
  const opposite = id ? controller.stoppedOpCancel(id) : FOLLOWS[verb];
  const undo = !opposite ? "" : opposite.endsWith(" ID") ? controller.stoppedUndoWithId(opposite, box) : controller.stoppedUndo(opposite, box);
  const what = id || verb in FOLLOWS ? controller.stoppedCarriesOn : "";
  return { line: controller.stoppedWatching(what, again, undo), exit: EXIT.interrupted };
}

async function* rawKeys(): AsyncGenerator<string> {
  process.stdin.setRawMode(true);
  try {
    for await (const chunk of process.stdin) yield String(chunk);
  } finally {
    process.stdin.setRawMode(false);
  }
}

export async function controllerMain(argv: string[]): Promise<number> {
  if (process.getuid?.() === 0) {
    console.log(controller.neverRoot);
    return EXIT.failed;
  }
  const d = realDeps();
  if (argv[0] === "mcp") {
    if (argv.length > 1) return EXIT.usage;
    await serve(d, readLines(Bun.stdin.stream()), (s) => process.stdout.write(s));
    return EXIT.ok;
  }
  // The clear is the controller's own, never the box's.
  const draw = screenDraw(redraws(process.stdout.isTTY, process.env.TERM), (l) => console.log(l));
  const stop = interrupted(argv.length && !front(argv) ? withStatus(expand(argv)) : argv);
  const watching = stop !== undefined;
  if (stop)
    process.on("SIGINT", () => {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      if (stop.line) console.error(controller.stoppedLine(stop.line));
      process.exit(stop.exit);
    });
  const quiet = !argv.length || ["self", "install", "notify", "mcp"].includes(argv[0]!) || argv.includes("--json") || watching;
  const note = quiet ? Promise.resolve(undefined) : updateNote(d).catch(() => undefined);
  const more: More = {
    user: userInfo().username,
    exists: (p) => existsSync(p),
    term: async (a) => await Bun.spawn(a, { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: { ...ENV, HOME: d.userHome } }).exited,
  };
  if (opens(argv)) return controllerTui({ ...d, ...more });
  const keys = !argv.length && process.stdin.isTTY ? rawKeys() : undefined;
  const code = await dispatch({ ...d, ...more }, argv, { out: (l) => console.log(l), draw, err: (l) => console.error(l), ...(keys ? { keys } : {}) });
  const n = await note;
  if (n) console.error(n);
  return code;
}

if (import.meta.main) void controllerMain(process.argv.slice(2)).then((code) => process.exit(code));
