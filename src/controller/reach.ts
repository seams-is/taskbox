// Before any command the controller checks, in its own Tailscale: Running; the paired StableNodeID listed, tagged tag:taskbox, not shared in, Online; the map's host key is the one stored at pairing.
// Then hello runs with the stored key only and checks role box, version and install ID. A mismatch stops the command; only a person re-pairing at a terminal changes it.
import { BUG, SAME_RELEASE_BUG } from "../bug.ts";
import { type Config, type ConfigRead, findBox, type Home, knownHostsFor, type Paired, readConfig, writeKnownHosts } from "./home.ts";
import type { Runner } from "./run.ts";
import type { Signer } from "./signer.ts";
import { type Answer, type Hello, type Kind, READS, readAnswer } from "./schema.ts";
import { rememberAnswers } from "./versions.ts";
import { boxCall, type SshFailure, type Target } from "./ssh.ts";
import { type AppKind, type Peer, readTailnet, type StatusRead, tailnetProblem, type TailnetState, whichApp } from "./tailscale.ts";
import { controller } from "../copy/index.ts";

export interface Deps {
  run: Runner;
  home: Home;
  version: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  ask: (prompt: string) => Promise<string>;
  // Runs a child that reads the terminal itself (sudo's password, a security key's PIN) with this process's reader let go (../terminal.ts).
  hand?: <T>(child: () => Promise<T>) => Promise<T>;
  tty: boolean;
  out: (line: string) => void;
  userHome: string;
  tailscaleApp?: string;
  sshPath?: string;
  exists?: (path: string) => boolean;
  uid?: number;
  signerFor?: (box: Paired, say: (line: string) => void) => Signer;
}

export interface Stop {
  stop: string;
  next: string;
}
export const isStop = (v: unknown): v is Stop => typeof v === "object" && v !== null && "stop" in v;

export const tsDeps = (d: Deps) => ({ run: d.run, app: d.tailscaleApp, exists: d.exists });
export const sshDeps = (d: Deps) => ({ run: d.run, path: d.sshPath });

export function configOrStop(d: Deps): { config: Config } | Stop {
  const r: ConfigRead = readConfig(d.home);
  if (r.ok) return { config: r.config };
  if (r.why === "missing" || r.why === "not-controller") return { stop: controller.notInstalledStop, next: controller.notInstalledNext };
  return { stop: controller.configUnreadableStop(d.home.config), next: controller.configUnreadableNext };
}

export const TAILSCALE_OFF = controller.tailscaleOff;

export async function tailnetOrStop(d: Deps): Promise<{ state: TailnetState; app?: AppKind } | Stop> {
  const r: StatusRead = await readTailnet(tsDeps(d));
  if (!r.ok) return { stop: tailnetProblem(r, r.why === "unreadable" ? await whichApp(tsDeps(d)) : "unknown"), next: controller.thenTypeCheck };
  if (!r.state.running) return { stop: TAILSCALE_OFF, next: controller.openTailscaleNext };
  return { state: r.state };
}

export function peerOrStop(box: Paired, s: TailnetState): { peer: Peer; address: string } | Stop {
  const peer = s.peers.find((p) => p.node === box.node);
  const repair = controller.anotherMachine;
  if (!peer) return { stop: controller.peerNotListed(box.name, box.node), next: controller.peerNotListedNext(repair) };
  if (peer.shared) return { stop: controller.peerShared(box.name), next: controller.peerSharedNext };
  if (!peer.tagged) return { stop: controller.peerUntagged(box.name), next: controller.peerUntaggedNext };
  if (!peer.online) return { stop: controller.pairOffline(box.name), next: controller.peerOfflineNext };
  if (!peer.hostKeys.includes(box.hostKey)) return { stop: controller.peerHostKey(box.name), next: repair };
  if (!peer.address) return { stop: controller.pairNoAddress(box.name), next: controller.peerNoAddressNext };
  return { peer, address: peer.address };
}

export function sshStop(name: string, why: SshFailure, limitMs: number, said?: string): Stop {
  switch (why) {
    case "no-account":
      return { stop: controller.sshNoAccount(name, said ? controller.sshSaid(said) : ""), next: controller.sshNoAccountNext(name) };
    case "host-key":
      return { stop: controller.sshHostKey(name), next: controller.anotherMachine };
    case "refused":
      return { stop: controller.sshRefused(name), next: controller.sshRefusedNext };
    case "offline":
      return { stop: controller.sshOffline(name), next: controller.peerOfflineNext };
    case "timeout":
      return { stop: controller.sshTimeout(name, Math.round(limitMs / 1000)), next: controller.sshTimeoutNext };
    case "too-big":
      return { stop: controller.sshTooBig(name), next: BUG };
    default:
      return { stop: `ssh to ${name} failed${said ? `: ${said}` : ""}.`, next: "Check Tailscale is connected on this Mac and on the box, then try again." };
  }
}

const versionStop = (name: string, theirs: number): Stop =>
  theirs > Math.max(...READS)
    ? { stop: controller.versionStop(name, theirs, READS.join(" and ")), next: controller.versionUpdateController }
    : { stop: controller.versionStop(name, theirs, READS.join(" and ")), next: controller.versionUpdateBox };

const NEXT_FOR: Record<string, string> = {
  usage: controller.nextUsage,
  renamed: controller.versionUpdateController,
  "refused-over-ssh": controller.nextRefusedOverSsh,
  "needs-confirm": controller.nextNeedsConfirm,
  denied: controller.nothingChanged,
  expired: controller.nextExpired,
};

export interface Lines {
  hello: string;
  status: string;
  jobs: (n: number) => string;
  log: string;
  check: string;
}
const LINES: Record<number, Lines> = {
  4: { hello: `hello --json --answers ${READS.join(",")}`, status: "status --json", jobs: (n) => `job list -n ${n} --json`, log: "logs --json", check: "check --json" },
  3: { hello: "hello", status: "status --json", jobs: (n) => `jobs ${n} --json`, log: "log --json", check: "check --json" },
};
export const linesFor = (version: number): Lines => LINES[version] ?? LINES[4]!;

type Got<K extends Kind> = Answer<K> | Stop | { usage: true };

async function read<K extends Kind>(d: Deps, t: Target, name: string, kind: K, line: string, limitMs: number, o: { installId?: string | null; version?: number }): Promise<Got<K>> {
  const r = await boxCall(sshDeps(d), t, line, limitMs);
  if (!r.ok) return sshStop(name, r.why, limitMs, r.said);
  const a = readAnswer(kind, r.stdout, o.installId, o.version);
  if (a.ok) return a.answer;
  if (a.why === "version") return versionStop(name, a.theirs);
  if (a.why === "box-error") {
    if (a.error.code === "usage" && kind === "hello") return { usage: true };
    return { stop: controller.boxSays(name, a.error.message, a.error.fix ? controller.boxSaysFix(a.error.fix) : ""), next: NEXT_FOR[a.error.code] ?? (a.error.fix ? controller.boxSaysFixNext : BUG) };
  }
  return { stop: controller.answerMismatch(name, kind, a.detail), next: SAME_RELEASE_BUG };
}

// Anything that doesn't match the schema stops the command.
export async function ask<K extends Kind>(d: Deps, t: Target, name: string, kind: K, line: string, limitMs: number, o: { installId?: string | null; version?: number } = {}): Promise<Answer<K> | Stop> {
  const a = await read(d, t, name, kind, line, limitMs, o);
  return "usage" in a ? { stop: controller.didntTake(name, kind), next: NEXT_FOR.usage! } : a;
}

export async function helloOf(d: Deps, t: Target, name: string): Promise<Hello | Stop> {
  const h = await read(d, t, name, "hello", linesFor(4).hello, 20_000, {});
  if (!("usage" in h)) return h;
  return ask(d, t, name, "hello", linesFor(3).hello, 20_000);
}

export function helloStop(name: string, h: Hello, installId: string | null): Stop | undefined {
  if (h.installId === null) return { stop: controller.noInstallId(name), next: controller.noInstallIdNext };
  if (installId !== null && h.installId !== installId) return { stop: controller.installIdChanged(name), next: controller.anotherMachine };
  return undefined;
}

export interface Connected {
  box: Paired;
  target: Target;
  hello: Hello;
  state: TailnetState;
}

export function chooseBoxes(c: Config, sel: string | undefined, all: boolean): Paired[] | Stop {
  const names = c.boxes.map((b) => b.name).join(", ");
  if (!c.boxes.length) return { stop: controller.noBoxPaired, next: controller.boxListNextAdd };
  if (sel === "all") return c.boxes;
  if (sel !== undefined) {
    const b = findBox(c, sel);
    if (!b) return { stop: controller.noBoxNamed(sel.replace(/[^\x20-\x7e]/g, "").slice(0, 64), names), next: controller.seeThemNext };
    return [b];
  }
  if (all) return c.boxes;
  const def = c.default !== null ? c.boxes.find((b) => b.node === c.default) : undefined;
  if (def) return [def];
  if (c.boxes.length === 1) return c.boxes;
  return { stop: controller.moreThanOneBox(names), next: controller.moreThanOneBoxNext(c.boxes[0]!.name) };
}

export async function connectBox(d: Deps, box: Paired, state: TailnetState): Promise<Connected | Stop> {
  const p = peerOrStop(box, state);
  if (isStop(p)) return p;
  // Each box's known-hosts file is written from the config before each call, and holds that box's key alone.
  const knownHosts = knownHostsFor(d.home, box.node);
  writeKnownHosts(knownHosts, box.node, box.hostKey);
  const target: Target = { address: p.address, node: box.node, knownHosts, user: box.agent };
  const h = await helloOf(d, target, box.name);
  if (isStop(h)) return h;
  const bad = helloStop(box.name, h, box.installId);
  if (bad) return bad;
  const dropped = rememberAnswers(d.home, box.node, box.name, h.answers, h.release);
  if (dropped) d.out(dropped);
  return { box, target, hello: h, state };
}
