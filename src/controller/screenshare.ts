// The box's screens from the controller, at the box's Tailscale address. workspace connect ID --screen:
// the box says which account a ready Whole runs as, and this controller opens macOS's Screen Sharing
// to it, which asks the account's password itself. workspace screen ID ACT: an agent workspace's
// desktop, as its pool account, with the password the box makes at each connect --screen.
import { chmodSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../command.ts";
import { actWords, parseAct } from "../workspace/screenact.ts";
import { act as vncAct, type Dial, open as openVnc, VncError } from "./vnc.ts";
import { answers, readLine } from "./forward.ts";
import { chooseBoxes, configOrStop, type Deps, isStop, peerOrStop, type Stop, tailnetOrStop } from "./reach.ts";
import { footer } from "./screens.ts";

export const OPEN = "/usr/bin/open";
// A macOS short name, as the box gives it: box text is untrusted here.
const ACCOUNT = /^[a-z_][a-z0-9_-]{0,31}$/;
// A Tailscale address: IPv4 in 100.64.0.0/10, or IPv6 in fd7a:115c:a1e0::/48.
const TS_ADDRESS = /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|fd7a:115c:a1e0(:[0-9a-f]{0,4}){1,5})$/i;

export function screenUrl(account: string, address: string): string | undefined {
  if (!ACCOUNT.test(account) || !TS_ADDRESS.test(address)) return undefined;
  return `vnc://${account}@${address.includes(":") ? `[${address}]` : address}`;
}

// One box read: the last envelope's result, from the box named (or the default).
export async function boxResult(d: Deps, argv: string[]): Promise<Record<string, unknown> | Stop> {
  const a = readLine(d, argv);
  if ("shown" in a) return { stop: a.shown.lines.join(" ").slice(0, 200) || "That can't be asked.", next: "Type taskbox help." };
  const list = await answers(d, a);
  if (isStop(list)) return list;
  const one = list[0]!;
  if (one.stop) return one.stop;
  const e = one.envelopes?.at(-1);
  if (!e || !e.result) return { stop: `${one.box.name} gave no answer taskbox reads to taskbox ${argv.slice(0, 2).join(" ")}.`, next: "Update taskbox on the box and this controller." };
  if (!e.ok) return { stop: e.lines.at(-1) ?? "The box refused.", next: e.error?.fix ?? "Type taskbox check at the box." };
  return e.result;
}

export const sel = (box?: string) => (box ? ["--box", box] : []);

// The box chosen, and its Tailscale address, or why not.
async function boxAt(d: Deps, box: string | undefined): Promise<{ name: string; address: string } | Stop> {
  const c = configOrStop(d);
  if (isStop(c)) return c;
  const chosen = chooseBoxes(c.config, box, false);
  if (isStop(chosen)) return chosen;
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return ts;
  const p = peerOrStop(chosen[0]!, ts.state);
  if (isStop(p)) return p;
  return TS_ADDRESS.test(p.address) ? { name: chosen[0]!.name, address: p.address } : { stop: "The box's Tailscale address isn't one taskbox opens.", next: "Type taskbox self check." };
}

const stopper = (out: (l: string) => void, now: string) => (line: string, next: string) => {
  for (const l of [line, ...footer(now, "Nothing changed.", next)]) out(l);
  return EXIT.failed;
};

export async function connectScreen(d: Deps, id: string, box: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = stopper(out, "Nothing opened.");
  const r = await boxResult(d, ["workspace", "connect", id, "--screen", ...sel(box)]);
  if (isStop(r)) return stop(r.stop, r.next);
  if (r.screen !== true || typeof r.account !== "string") return stop("The box gave no account for Screen Sharing.", "Update taskbox on the box and this controller.");
  if (typeof r.password === "string") return stop(`${id} is an agent's: its screen is driven with taskbox workspace screen.`, `taskbox workspace screen ${id} shot`);
  const at = await boxAt(d, box);
  if (isStop(at)) return stop(at.stop, at.next);
  const url = screenUrl(r.account, at.address);
  if (!url) return stop("The box's answer or its Tailscale address isn't one taskbox opens.", "Type taskbox workspace status ID.");
  const o = await d.run([OPEN, url], { limitMs: 20_000, maxBytes: 4_000 });
  if (o.code !== 0) return stop("Screen Sharing didn't open.", "Open Screen Sharing yourself, and connect to the box by its Tailscale name.");
  for (const l of [`Opened Screen Sharing to ${r.account} on ${at.name}. It asks that account's password, and can keep it in your keychain.`, ...footer(`${id} is ready.`, "Opened Screen Sharing.", `taskbox workspace end ${id} when you are done.`)]) out(l);
  return EXIT.ok;
}

// workspace screen ID ACT: a fresh password from the box (connect --screen, with the claim key's
// proof), one act over Screen Sharing as the pool account, and for a shot a PNG in the agents
// user's own ~/.taskbox/screens, made by sips from the frame.
export const SIPS = "/usr/bin/sips";
export const screensHere = (userHome: string) => join(userHome, ".taskbox", "screens");

export async function screenAct(d: Deps & { dialVnc?: Dial }, id: string, words: readonly string[], double: boolean, box: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = stopper(out, "Nothing done.");
  const a = parseAct(words, double);
  if ("why" in a) return stop(a.why, "Type taskbox workspace screen --help.");
  const at = await boxAt(d, box);
  if (isStop(at)) return stop(at.stop, at.next);
  const r = await boxResult(d, ["workspace", "connect", id, "--screen", "--box", at.name]);
  if (isStop(r)) return stop(r.stop, r.next);
  if (r.screen !== true || typeof r.account !== "string" || !ACCOUNT.test(r.account) || typeof r.password !== "string" || !/^[A-Za-z0-9]{24}$/.test(r.password)) return stop(`${id} has no agent screen on ${at.name}.`, `taskbox workspace status ${id}`);
  let v;
  try {
    v = await openVnc({ host: at.address, user: r.account, password: r.password, ...(d.dialVnc ? { dial: d.dialVnc } : {}) });
  } catch (e) {
    return stop(`${id}'s screen: ${e instanceof VncError ? e.message : "the connection failed"}.`, `taskbox workspace status ${id}`);
  }
  try {
    const done = await vncAct(v, a);
    if (!done.bmp) {
      for (const l of [`${id}: ${actWords(a)}.`, ...footer(`${id}'s screen.`, `Sent ${actWords(a)}.`, `taskbox workspace screen ${id} shot`)]) out(l);
      return EXIT.ok;
    }
    const dir = screensHere(d.userHome);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) return stop(`${dir} isn't this user's own folder.`, "Check the agents user's ~/.taskbox folder.");
    chmodSync(dir, 0o700);
    const name = `${at.name.toLowerCase().replace(/[^a-z0-9-]/g, "") || "box"}-${id}`;
    const [raw, png] = [join(dir, `${name}.bmp`), join(dir, `${name}.png`)];
    writeFileSync(raw, done.bmp, { mode: 0o600 });
    const made = await d.run([SIPS, "-s", "format", "png", raw, "--out", png], { limitMs: 30_000, maxBytes: 8_000 });
    rmSync(raw, { force: true });
    if (made.code !== 0) return stop("sips couldn't make the frame a PNG.", `taskbox workspace screen ${id} shot`);
    for (const l of [`Saved the frame at ${png}, ${v.width} by ${v.height}. Its pixels are the points move and click take.`, ...footer(`${id}'s screen.`, "Saved a frame.", `taskbox workspace screen ${id} click X Y`)]) out(l);
    return EXIT.ok;
  } catch (e) {
    return stop(`${id}'s screen: ${e instanceof VncError ? e.message : "the connection failed"}.`, `taskbox workspace status ${id}`);
  } finally {
    v.close();
  }
}
