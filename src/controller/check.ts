import { existsSync } from "node:fs";
import { controller } from "../copy/index.ts";
import { join } from "node:path";
import { pairedNames } from "./commands.ts";
import { type SetupDeps, STEPS } from "./setup.ts";
import { signingKey } from "./signer.ts";
import { helloOf, type Connected, type Deps, helloStop, isStop, peerOrStop, tsDeps } from "./reach.ts";
import { knownHostsFor, type Paired, readConfig, writeKnownHosts } from "./home.ts";
import type { TailnetState } from "./tailscale.ts";
import { ANSWERS } from "./schema.ts";
import { footer, header, type Screen } from "./screens.ts";
import { APP_NAMES, readTailnet, tailnetProblem, whichApp } from "./tailscale.ts";

export interface Line {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}


export interface BoxLines {
  box: Paired;
  lines: Line[];
  connected?: Connected;
}

export async function controllerChecks(d: Deps, setupDeps?: SetupDeps): Promise<{ lines: Line[]; boxes: BoxLines[] }> {
  const out: Line[] = [];
  const add = (name: string, ok: boolean, detail: string, fix?: string) => out.push({ name, ok, detail, ...(ok ? {} : { fix }) });

  const ts = await readTailnet(tsDeps(d));
  const app = await whichApp(tsDeps(d));
  if (!ts.ok) add(controller.checkTailscale, false, controller.checkTailscaleCantBeRead, tailnetProblem(ts, app));
  else add(controller.checkTailscale, ts.state.running, ts.state.running ? controller.checkTailscaleOn : controller.checkTailscaleOff(ts.state.backendState || controller.checkTailscaleReadsNothing), controller.checkTailscaleConnect);
  add(controller.checkTailscaleApp, app === "app-store" || app === "standalone", APP_NAMES[app], app === "none" ? controller.checkTailscaleInstall : controller.checkTailscaleUseAppStore);

  const cfg = readConfig(d.home);
  const boxes = cfg.ok ? cfg.config.boxes : [];
  if (!cfg.ok) add(controller.checkConfig, false, cfg.why === "missing" || cfg.why === "not-controller" ? controller.checkConfigNotController : controller.checkConfigUnreadable(d.home.config), controller.checkConfigReinstall);
  else add(controller.checkConfig, cfg.mode === 0o600, cfg.mode === 0o600 ? controller.checkConfigMode600 : controller.checkConfigModeOpen(cfg.mode.toString(8)), controller.checkConfigChmod(d.home.config));
  const installed = existsSync(join(d.home.bin, "taskbox")) && existsSync(join(d.home.current, "app", "src", "controller", "main.ts"));
  add(controller.checkInstall, installed, installed ? controller.checkInstallSigned(d.version) : controller.checkInstallNoSigned, controller.checkInstallReinstall);

  add(controller.checkPairing, boxes.length > 0, boxes.length ? controller.checkPairingBoxes(boxes.length, boxes.length === 1 ? controller.checkBoxSingular : controller.checkBoxPlural, boxes.map((b) => b.name).join(", ")) : controller.checkPairingNone, controller.checkPairingAdd);
  const key = signingKey(d.home, d.uid ?? -1);
  add(controller.checkApproverKey, "key" in key, "key" in key ? key.fingerprint : key.why, controller.checkApproverKeyAdd);
  if (setupDeps)
    for (const st of STEPS) {
      const done = await st.done(setupDeps);
      add(st.name, done, done ? controller.checkStepDone : controller.checkStepNotDone, st.signIn ? controller.checkStepSignIn : controller.checkStepFix);
    }
  const state = ts.ok && ts.state.running ? ts.state : undefined;
  return { lines: out, boxes: await Promise.all(boxes.map((b) => boxLines(d, b, state))) };
}

async function boxLines(d: Deps, box: Paired, state: TailnetState | undefined): Promise<BoxLines> {
  const out: Line[] = [];
  const add = (name: string, ok: boolean, detail: string, fix?: string) => out.push({ name, ok, detail, ...(ok ? {} : { fix }) });
  if (!state) {
    add(controller.checkPairing, false, controller.checkPairingUnchecked, controller.checkFixAboveFirst);
    return { box, lines: out };
  }
  const p = peerOrStop(box, state);
  if (isStop(p)) {
    add(controller.checkPairing, false, p.stop, p.next);
    return { box, lines: out };
  }
  add(controller.checkPairing, true, controller.checkPairingOk(box.name, box.node));
  const knownHosts = knownHostsFor(d.home, box.node);
  writeKnownHosts(knownHosts, box.node, box.hostKey);
  const target = { address: p.address, node: box.node, knownHosts, user: box.agent };
  const h = await helloOf(d, target, box.name);
  if (isStop(h)) {
    add(controller.checkAgentAccount, false, h.stop, h.next);
    add(controller.checkBoxRelease, false, controller.checkNotChecked, controller.checkFixAboveFirst);
    return { box, lines: out };
  }
  const bad = helloStop(box.name, h, box.installId);
  add(controller.checkAgentAccount, !bad, bad ? bad.stop : controller.checkAgentAccountOk(box.agent), bad?.next);
  add(controller.checkBoxRelease, true, controller.checkBoxReleaseOk(h.release ?? controller.checkReleaseNotKnown, h.answers, d.version, ANSWERS));
  return bad ? { box, lines: out } : { box, lines: out, connected: { box, target, hello: h, state } };
}

const lineText = (l: Line) => `${l.ok ? controller.checkOk : controller.checkFail}  ${l.name}: ${l.detail}${l.fix ? `. ${l.fix}` : ""}`.replace(/\.\. /g, ". ");

export async function check(d: Deps, setupDeps?: SetupDeps): Promise<Screen> {
  const r = await controllerChecks(d, setupDeps);
  const lines = [header(r.boxes.length ? r.boxes.map((b) => b.box.name) : pairedNames(d), d.version), controller.checkOnThisController, ...r.lines.map(lineText)];
  let failed = r.lines.filter((l) => !l.ok).length;
  for (const b of r.boxes) {
    lines.push("", controller.checkBoxPairing(b.box.name), ...b.lines.map(lineText));
    failed += b.lines.filter((l) => !l.ok).length;
  }
  const now = failed ? (failed === 1 ? controller.checkFailsOne(failed) : controller.checkFailsMany(failed)) : controller.checkEveryPasses;
  // The end: the first failing line's fix in full, named with its box, or that all passed.
  const all = [...r.lines.map((l) => ({ l, name: l.name })), ...r.boxes.flatMap((b) => b.lines.map((l) => ({ l, name: controller.checkOnBox(b.box.name, l.name) })))];
  const first = all.find((x) => !x.l.ok);
  const end = first ? [controller.checkSomeFailed(failed, all.length), controller.checkFixFirst(first.name, `${first.l.detail}${first.l.fix ? `. ${first.l.fix}` : ""}`.replace(/\.\. /g, ". "))] : [controller.checkAllPassed(all.length)];
  return { lines: [...lines, "", ...end, ...footer(now, controller.checkDid, failed ? controller.checkNextFix : controller.checkNextNothing)], code: failed ? 1 : 0 };
}
