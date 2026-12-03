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

export interface Deps {
  run: Runner;
  home: Home;
  version: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  ask: (prompt: string) => Promise<string>;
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
  if (r.why === "missing" || r.why === "not-controller") return { stop: "taskbox isn't installed for a controller on this Mac.", next: "Install taskbox for a controller, from its release page." };
  return { stop: `taskbox's config couldn't be read (${d.home.config}).`, next: "Install taskbox for a controller again. Its pairings are lost, so type taskbox box add after." };
}

export const TAILSCALE_OFF = "Tailscale is off on this Mac: open Tailscale and connect, then try again.";

export async function tailnetOrStop(d: Deps): Promise<{ state: TailnetState; app?: AppKind } | Stop> {
  const r: StatusRead = await readTailnet(tsDeps(d));
  if (!r.ok) return { stop: tailnetProblem(r, r.why === "unreadable" ? await whichApp(tsDeps(d)) : "unknown"), next: "Then type taskbox check." };
  if (!r.state.running) return { stop: TAILSCALE_OFF, next: "Open the Tailscale app and connect." };
  return { state: r.state };
}

export function peerOrStop(box: Paired, s: TailnetState): { peer: Peer; address: string } | Stop {
  const peer = s.peers.find((p) => p.node === box.node);
  const repair = "This may be another machine: check the box yourself before pairing it again.";
  if (!peer) return { stop: `Tailscale doesn't list the paired box, ${box.name} (${box.node}).`, next: `It may have left the tailnet. ${repair}` };
  if (peer.shared) return { stop: `${box.name} is shared in from another tailnet, so taskbox won't talk to it.`, next: "Nothing to do here: taskbox only talks to boxes in your own tailnet." };
  if (!peer.tagged) return { stop: `${box.name} no longer carries tag:taskbox in Tailscale.`, next: "Check the box's tags in the Tailscale admin console." };
  if (!peer.online) return { stop: `${box.name} is offline in Tailscale.`, next: "Check the box is on and connected to Tailscale, then try again." };
  if (!peer.hostKeys.includes(box.hostKey)) return { stop: `${box.name}'s host key in Tailscale isn't the one paired.`, next: repair };
  if (!peer.address) return { stop: `Tailscale lists no address for ${box.name}.`, next: "Check the box is connected to Tailscale, then try again." };
  return { peer, address: peer.address };
}

export function sshStop(name: string, why: SshFailure, limitMs: number, said?: string): Stop {
  switch (why) {
    case "no-account":
      return { stop: `${name} has no account for this controller to reach${said ? ` (${said})` : ""}.`, next: `At ${name}, taskbox status shows the right account on its Controller line. Then type taskbox box add ${name} --agent ACCOUNT.` };
    case "host-key":
      return { stop: `${name}'s host key doesn't match the one paired.`, next: "This may be another machine: check the box yourself before pairing it again." };
    case "refused":
      return { stop: `Tailscale refused the agent account on ${name}.`, next: "Check the tailnet policy lets your user reach the agent account on tag:taskbox: taskbox policy show --box all." };
    case "offline":
      return { stop: `Can't reach ${name} over Tailscale.`, next: "Check the box is on and connected to Tailscale, then try again." };
    case "timeout":
      return { stop: `${name} didn't answer within ${Math.round(limitMs / 1000)} s.`, next: "Try again. If it keeps happening, look at the box's screen." };
    case "too-big":
      return { stop: `${name} sent more than taskbox reads, so the command stopped.`, next: BUG };
    default:
      return { stop: `ssh to ${name} failed${said ? `: ${said}` : ""}.`, next: "Check Tailscale is connected on this Mac and on the box, then try again." };
  }
}

const versionStop = (name: string, theirs: number): Stop =>
  theirs > Math.max(...READS)
    ? { stop: `${name} answers in version ${theirs}, and this controller reads versions ${READS.join(" and ")}.`, next: "Update taskbox on this controller." }
    : { stop: `${name} answers in version ${theirs}, and this controller reads versions ${READS.join(" and ")}.`, next: "Update taskbox on the box: at the box, as your admin user, type taskbox update." };

const NEXT_FOR: Record<string, string> = {
  usage: "Update taskbox on this controller, or on the box.",
  renamed: "Update taskbox on this controller.",
  "refused-over-ssh": "Do it at the box.",
  "needs-confirm": "At the box, type taskbox confirm.",
  denied: "Nothing changed.",
  expired: "Try again.",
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
    return { stop: `${name} says: ${a.error.message}${a.error.fix ? ` The box's own words for the fix: ${a.error.fix}` : ""}`, next: NEXT_FOR[a.error.code] ?? (a.error.fix ? "Follow the box's own words for the fix, above." : BUG) };
  }
  return { stop: `${name}'s answer to ${kind} doesn't match what taskbox reads (${a.detail}), so the command stopped.`, next: SAME_RELEASE_BUG };
}

// Anything that doesn't match the schema stops the command.
export async function ask<K extends Kind>(d: Deps, t: Target, name: string, kind: K, line: string, limitMs: number, o: { installId?: string | null; version?: number } = {}): Promise<Answer<K> | Stop> {
  const a = await read(d, t, name, kind, line, limitMs, o);
  return "usage" in a ? { stop: `${name} didn't take ${kind}.`, next: NEXT_FOR.usage! } : a;
}

export async function helloOf(d: Deps, t: Target, name: string): Promise<Hello | Stop> {
  const h = await read(d, t, name, "hello", linesFor(4).hello, 20_000, {});
  if (!("usage" in h)) return h;
  return ask(d, t, name, "hello", linesFor(3).hello, 20_000);
}

export function helloStop(name: string, h: Hello, installId: string | null): Stop | undefined {
  if (h.installId === null) return { stop: `${name} has no install ID, so it can't be paired.`, next: "Update taskbox on the box to v2.0.0 or later: at the box, as your admin user, type taskbox update." };
  if (installId !== null && h.installId !== installId) return { stop: `${name}'s install ID isn't the one paired: the box was reinstalled.`, next: "This may be another machine: check the box yourself before pairing it again." };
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
  if (!c.boxes.length) return { stop: "No box is paired with this controller.", next: "Type taskbox box add." };
  if (sel === "all") return c.boxes;
  if (sel !== undefined) {
    const b = findBox(c, sel);
    if (!b) return { stop: `No paired box is named ${sel.replace(/[^\x20-\x7e]/g, "").slice(0, 64)}. Paired: ${names}.`, next: "Type taskbox box list to see them." };
    return [b];
  }
  if (all) return c.boxes;
  const def = c.default !== null ? c.boxes.find((b) => b.node === c.default) : undefined;
  if (def) return [def];
  if (c.boxes.length === 1) return c.boxes;
  return { stop: `More than one box is paired: ${names}.`, next: `Add --box and a name, such as --box ${c.boxes[0]!.name}, or type taskbox box use ${c.boxes[0]!.name}.` };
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
