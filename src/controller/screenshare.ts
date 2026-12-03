// workspace connect ID --screen: the box says which account a ready Whole runs as; macOS Screen Sharing asks that account's password itself.
import { chmodSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../command.ts";
import { actWords, parseAct } from "../workspace/screenact.ts";
import { act as vncAct, type Dial, open as openVnc, VncError } from "./vnc.ts";
import { answers, readLine } from "./forward.ts";
import { chooseBoxes, configOrStop, type Deps, isStop, peerOrStop, type Stop, tailnetOrStop } from "./reach.ts";
import { footer } from "./screens.ts";
import { controller } from "../copy/index.ts";

export const OPEN = "/usr/bin/open";
// A macOS short name, as the box gives it: box text is untrusted here.
const ACCOUNT = /^[a-z_][a-z0-9_-]{0,31}$/;
const TS_ADDRESS = /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|fd7a:115c:a1e0(:[0-9a-f]{0,4}){1,5})$/i;

export function screenUrl(account: string, address: string): string | undefined {
  if (!ACCOUNT.test(account) || !TS_ADDRESS.test(address)) return undefined;
  return `vnc://${account}@${address.includes(":") ? `[${address}]` : address}`;
}

export async function boxResult(d: Deps, argv: string[]): Promise<Record<string, unknown> | Stop> {
  const a = readLine(d, argv);
  if ("shown" in a) return { stop: a.shown.lines.join(" ").slice(0, 200) || controller.shareCantBeAsked, next: controller.typeHelp };
  const list = await answers(d, a);
  if (isStop(list)) return list;
  const one = list[0]!;
  if (one.stop) return one.stop;
  const e = one.envelopes?.at(-1);
  if (!e || !e.result) return { stop: controller.shareNoAnswer(one.box.name, argv.slice(0, 2).join(" ")), next: controller.shareUpdateBoth };
  if (!e.ok) return { stop: e.lines.at(-1) ?? controller.shareBoxRefused, next: e.error?.fix ?? controller.shareCheckAtBox };
  return e.result;
}

export const sel = (box?: string) => (box ? ["--box", box] : []);

async function boxAt(d: Deps, box: string | undefined): Promise<{ name: string; address: string } | Stop> {
  const c = configOrStop(d);
  if (isStop(c)) return c;
  const chosen = chooseBoxes(c.config, box, false);
  if (isStop(chosen)) return chosen;
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return ts;
  const p = peerOrStop(chosen[0]!, ts.state);
  if (isStop(p)) return p;
  return TS_ADDRESS.test(p.address) ? { name: chosen[0]!.name, address: p.address } : { stop: controller.shareAddressNotOpened, next: controller.pairConfigChangedNext };
}

const stopper = (out: (l: string) => void, now: string) => (line: string, next: string) => {
  for (const l of [line, ...footer(now, controller.nothingChanged, next)]) out(l);
  return EXIT.failed;
};

export async function connectScreen(d: Deps, id: string, box: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = stopper(out, controller.shareNothingOpened);
  const r = await boxResult(d, ["workspace", "connect", id, "--screen", ...sel(box)]);
  if (isStop(r)) return stop(r.stop, r.next);
  if (r.screen !== true || typeof r.account !== "string") return stop(controller.shareNoAccount, controller.shareUpdateBoth);
  if (typeof r.password === "string") return stop(controller.shareAgentsScreen(id), controller.shareShotNext(id));
  const at = await boxAt(d, box);
  if (isStop(at)) return stop(at.stop, at.next);
  const url = screenUrl(r.account, at.address);
  if (!url) return stop(controller.shareAnswerNotOpened, controller.shareStatusIdNext);
  const o = await d.run([OPEN, url], { limitMs: 20_000, maxBytes: 4_000 });
  if (o.code !== 0) return stop(controller.shareDidntOpen, controller.shareDidntOpenNext);
  for (const l of [controller.shareOpened(r.account, at.name), ...footer(controller.shareReady(id), controller.shareOpenedDid, controller.shareEndNext(id))]) out(l);
  return EXIT.ok;
}

// workspace screen ID ACT: a fresh password from the box (with the claim key's proof), one act as the pool account;
// a shot is a PNG in the agent user's own ~/.taskbox/screens.
export const SIPS = "/usr/bin/sips";
export const screensHere = (userHome: string) => join(userHome, ".taskbox", "screens");

export async function screenAct(d: Deps & { dialVnc?: Dial }, id: string, words: readonly string[], double: boolean, box: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = stopper(out, controller.shareNothingDone);
  const a = parseAct(words, double);
  if ("why" in a) return stop(a.why, controller.shareScreenHelpNext);
  const at = await boxAt(d, box);
  if (isStop(at)) return stop(at.stop, at.next);
  const r = await boxResult(d, ["workspace", "connect", id, "--screen", "--box", at.name]);
  if (isStop(r)) return stop(r.stop, r.next);
  if (r.screen !== true || typeof r.account !== "string" || !ACCOUNT.test(r.account) || typeof r.password !== "string" || !/^[A-Za-z0-9]{24}$/.test(r.password)) return stop(controller.shareNoAgentScreen(id, at.name), controller.shareStatusNext(id));
  let v;
  try {
    v = await openVnc({ host: at.address, user: r.account, password: r.password, ...(d.dialVnc ? { dial: d.dialVnc } : {}) });
  } catch (e) {
    return stop(controller.shareScreenFailed(id, e instanceof VncError ? e.message : controller.shareConnectionFailed), controller.shareStatusNext(id));
  }
  try {
    const done = await vncAct(v, a);
    if (!done.bmp) {
      for (const l of [controller.shareActed(id, actWords(a)), ...footer(controller.shareScreenFooter(id), controller.shareSent(actWords(a)), controller.shareShotNext(id))]) out(l);
      return EXIT.ok;
    }
    const dir = screensHere(d.userHome);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) return stop(controller.shareNotOwnFolder(dir), controller.shareNotOwnFolderNext);
    chmodSync(dir, 0o700);
    const name = `${at.name.toLowerCase().replace(/[^a-z0-9-]/g, "") || "box"}-${id}`;
    const [raw, png] = [join(dir, `${name}.bmp`), join(dir, `${name}.png`)];
    writeFileSync(raw, done.bmp, { mode: 0o600 });
    const made = await d.run([SIPS, "-s", "format", "png", raw, "--out", png], { limitMs: 30_000, maxBytes: 8_000 });
    rmSync(raw, { force: true });
    if (made.code !== 0) return stop(controller.shareSipsFailed, controller.shareShotNext(id));
    for (const l of [controller.shareSaved(png, v.width, v.height), ...footer(controller.shareScreenFooter(id), controller.shareSavedDid, controller.shareClickNext(id))]) out(l);
    return EXIT.ok;
  } catch (e) {
    return stop(controller.shareScreenFailed(id, e instanceof VncError ? e.message : controller.shareConnectionFailed), controller.shareStatusNext(id));
  } finally {
    v.close();
  }
}
