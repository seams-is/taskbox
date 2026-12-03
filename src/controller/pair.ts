// box add: Tailscale proves which box it is (StableNodeID and tag in its signed map). Pairing grants nothing: it lets
// the controller notice a swapped or reinstalled box, so a changed key or install ID needs a person.
import { createHash } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { agentProblem, type Config, configProblem, findBox, knownHostsFor, MAX_BOXES, type Paired, readConfig, writeConfig, writeKnownHosts } from "./home.ts";
import { appendEvent } from "./events.ts";
import { chooseBoxes, configOrStop, type Deps, helloOf, helloStop, isStop, tailnetOrStop } from "./reach.ts";
import { stopScreen } from "./commands.ts";
import { footer, header, type Screen } from "./screens.ts";
import { boxes, type Peer } from "./tailscale.ts";
import { controller } from "../copy/index.ts";

export interface AddAsk {
  name?: string;
  agent?: string;
  yes?: boolean;
}

export interface AfterPairing {
  phase: "connecting" | "checking";
  argv: string[];
}
export const AFTER: AfterPairing[] = [
  { phase: "connecting", argv: ["connect", "status"] },
  { phase: "checking", argv: ["check", "--away"] },
];

export function choices(list: Peer[], paired: Set<string> = new Set()): string[] {
  const count = new Map<string, number>();
  for (const p of list) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return list.map((p, i) => controller.pairChoiceRow(i + 1, p.name, count.get(p.name)! > 1 ? controller.pairChoiceNodeMark(p.node) : "", p.online ? controller.pairChoiceOnline : controller.pairChoiceOffline, paired.has(p.node) ? controller.pairChoicePaired : ""));
}

export const keyPrint = (b64: string) => `SHA256:${createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "")}`;

export async function pair(d: Deps, a: AddAsk = {}): Promise<{ box: Paired; fresh: boolean } | Screen> {
  const c = configOrStop(d);
  if (isStop(c)) return stopScreen(d, c, null);
  const names = c.config.boxes.map((b) => b.name);
  const top = header(names, d.version);
  const pairedNow = names.length ? controller.pairedWithNames(names.join(", ")) : controller.boxNotPairedDid;
  const none = (stop: string, next: string): Screen => ({ lines: [top, stop, ...footer(pairedNow, controller.nothingChanged, next)], code: 1 });
  if (!d.tty && (!a.yes || a.name === undefined)) return stopScreen(d, { stop: controller.pairNeedsTerminalStop, next: controller.pairNeedsTerminalNext }, names);
  d.out(top);
  d.out(controller.pairFinding);
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return none(ts.stop, ts.next);
  const found = boxes(ts.state).sort((x, y) => x.name.localeCompare(y.name) || x.node.localeCompare(y.node));
  const ignored = ts.state.peers.filter((p) => p.tagged && p.shared).length;
  if (!found.length) return none(controller.pairNoBoxTagged(ignored ? controller.pairNoBoxIgnored(ignored) : ""), controller.pairNoBoxNext);

  let peer: Peer | undefined;
  if (a.name !== undefined) {
    const named = found.filter((p) => p.name.toLowerCase() === a.name!.toLowerCase() || p.node === a.name);
    if (named.length !== 1) return none(named.length ? controller.pairTwoNamed(a.name) : controller.pairNoneNamed(a.name.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64)), controller.pairSeeListNext);
    peer = named[0];
  } else {
    d.out(controller.pairBoxesInTailnet);
    for (const l of choices(found, new Set(c.config.boxes.map((b) => b.node)))) d.out(l);
    if (ignored) d.out(controller.pairSharedLeftOut(ignored, ignored === 1 ? controller.pairIs : controller.pairAre));
    const pick = (await d.ask(found.length === 1 ? controller.pairPickOnly : controller.pairPickNumber(found.length))).trim();
    const n = /^\d{1,4}$/.test(pick) ? Number(pick) : 0;
    peer = found[n - 1];
  }
  if (!peer) return none(controller.pairNoPick, controller.pairTryAgainNext);
  if (!peer.online) return none(controller.pairOffline(peer.name), controller.pairOfflineNext);
  if (!peer.address) return none(controller.pairNoAddress(peer.name), controller.pairNoAddressNext);
  if (peer.hostKeys.length !== 1) return none(controller.pairHostKeys(peer.hostKeys.length ? controller.pairMoreThanOne : controller.pairNo, peer.name), controller.pairHostKeysNext);
  const clash = c.config.boxes.find((b) => b.node !== peer!.node && b.name.toLowerCase() === peer!.name.toLowerCase());
  if (clash) return none(controller.pairClash(clash.node, peer.name), controller.pairClashNext);
  const before = c.config.boxes.find((b) => b.node === peer!.node);
  if (!before && c.config.boxes.length >= MAX_BOXES) return none(controller.pairMaxBoxes(MAX_BOXES), controller.pairMaxBoxesNext);
  if (c.config.boxes.some((b) => b.node !== peer!.node && b.node.toLowerCase() === peer!.name.toLowerCase())) return none(controller.pairNamedAfterId(peer.name), controller.pairNamedAfterIdNext);

  // The account differs per box, so it is never guessed: --agent, the pairing already made, or the person types it.
  let agent = a.agent ?? before?.agent;
  if (agent === undefined) {
    if (!d.tty || a.yes) return none(`taskbox box add needs the account this controller logs in as on ${peer.name}.`, `At ${peer.name}, taskbox status shows it on its Controller line. Then type taskbox box add ${peer.name} --agent ACCOUNT.`);
    agent = (await d.ask(`Which account on ${peer.name} does this controller log in as? At ${peer.name}, taskbox status shows it on its Controller line. Type it: `)).trim();
  }
  const badAgent = agentProblem(agent);
  if (badAgent) return none(`The account ${agent.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32)} ${badAgent}.`, `At ${peer.name}, taskbox status shows the account on its Controller line.`);
  d.out(controller.pairPairing(peer.name, peer.node, agent));
  const own = knownHostsFor(d.home, peer.node);
  const trial = `${own}.pairing`;
  writeKnownHosts(trial, peer.node, peer.hostKeys[0]!);
  try {
    const h = await helloOf(d, { address: peer.address, node: peer.node, knownHosts: trial, user: agent }, peer.name);
    if (isStop(h)) return none(h.stop, h.next);
    const bad = helloStop(peer.name, h, null);
    if (bad) return none(bad.stop, bad.next);
    if (before && before.hostKey === peer.hostKeys[0] && before.installId === h.installId && before.agent === agent) {
      d.out(controller.pairAlready(peer.name, agent));
      return { box: before, fresh: false };
    }
    // A changed host key or install ID may be another machine: only a person at a terminal, who reads
    // the old and new values and types the box's name, pairs it again. -y never covers it.
    if (before && (before.hostKey !== peer.hostKeys[0] || before.installId !== h.installId)) {
      if (!d.tty) return none(controller.pairChangedNoTty(peer.name), controller.pairChangedNoTtyNext);
      d.out(controller.pairChanged(peer.name));
      d.out(controller.pairChangedHostKey(keyPrint(before.hostKey), keyPrint(peer.hostKeys[0]!)));
      d.out(controller.pairChangedInstallId(before.installId, h.installId!));
      const typed = (await d.ask(controller.pairTypeNameAgain(peer.name))).trim();
      if (typed.toLowerCase() !== peer.name.toLowerCase()) return none(controller.pairNameMismatch, controller.nothingToDo);
    } else if (!a.yes) {
      const yes = (await d.ask(controller.pairConfirm(before ? controller.pairConfirmPair : controller.pairConfirmAdd, peer.name, peer.node, before ? controller.pairConfirmAgain : "", agent))).trim().toLowerCase();
      if (yes !== "yes") return none(controller.pairNotYes, controller.nothingToDo);
    }
    const entry: Paired = { name: peer.name, node: peer.node, installId: h.installId!, hostKey: peer.hostKeys[0]!, agent, pairedAt: d.now() };
    const now = readConfig(d.home);
    if (!now.ok) return none(controller.pairConfigChanged, controller.pairConfigChangedNext);
    const config: Config = { ...now.config, boxes: [...now.config.boxes.filter((b) => b.node !== peer!.node), entry] };
    const why = configProblem(config.boxes);
    if (why) return none(controller.pairNotPairedWhy(why), controller.pairNotPairedWhyNext);
    writeConfig(d.home, config);
    renameSync(trial, own);
    appendEvent(d.home, d.now(), "box.paired", controller.pairEvent(peer.name, agent), { node: peer.node, installId: entry.installId });
    const rel = h.release ? controller.pairRuns(h.release, h.release !== d.version ? controller.pairAndController(d.version) : "") : "";
    d.out(controller.pairPairedWith(peer.name, peer.node, rel).trim());
    return { box: entry, fresh: true };
  } finally {
    rmSync(trial, { force: true });
  }
}

// box remove drops a pinned key, so it needs a person at a terminal who types the box's name: no -y,
// so a remove then an add can't pin a changed box unattended.
export async function boxRemove(d: Deps, sel: string): Promise<Screen> {
  const c = configOrStop(d);
  if (isStop(c)) return stopScreen(d, c, null);
  const shown = sel.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
  const box = findBox(c.config, sel);
  if (!box) return stopScreen(d, { stop: controller.boxShowNoBox(shown), next: controller.seeThemNext });
  if (!d.tty) return stopScreen(d, { stop: controller.removeNeedsTerminalStop, next: controller.removeNeedsTerminalNext });
  const typed = (await d.ask(controller.removeAsk(box.name))).trim();
  if (typed.toLowerCase() !== box.name.toLowerCase()) return stopScreen(d, { stop: controller.removeNameMismatch, next: controller.nothingToDo });
  const rest = c.config.boxes.filter((b) => b.node !== box.node);
  writeConfig(d.home, { ...c.config, boxes: rest, default: c.config.default === box.node ? null : c.config.default });
  rmSync(knownHostsFor(d.home, box.node), { force: true });
  appendEvent(d.home, d.now(), "box.removed", controller.removeEvent(box.name), { node: box.node });
  const names = rest.map((b) => b.name);
  return { lines: [header(names, d.version), controller.removeDone(box.name, box.node), ...footer(names.length ? controller.pairedWithNames(names.join(", ")) : controller.boxNotPairedDid, controller.removeEvent(box.name), names.length ? controller.nothingToDo : controller.boxListNextAdd)], code: 0 };
}

export function boxUse(d: Deps, sel: string): Screen {
  const c = configOrStop(d);
  if (isStop(c)) return stopScreen(d, c, null);
  const chosen = chooseBoxes(c.config, sel, false);
  if (isStop(chosen) || sel === "all") return stopScreen(d, isStop(chosen) ? chosen : { stop: controller.useTakesOne, next: controller.seeThemNext });
  const box = chosen[0]!;
  writeConfig(d.home, { ...c.config, default: box.node });
  appendEvent(d.home, d.now(), "box.default", controller.useEvent(box.name), { node: box.node });
  return { lines: [header(box.name, d.version), controller.useEvent(box.name), ...footer(controller.useDefaultBox(box.name), controller.useDid(box.name), controller.nothingToDo)], code: 0 };
}
