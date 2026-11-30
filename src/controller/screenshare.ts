// taskbox workspace connect ID --screen on the controller: the box says which account a ready Whole
// runs as (its own workspace connect --screen), and this controller opens macOS's Screen Sharing to
// that account at the box's Tailscale address. Screen Sharing asks the account's password itself, and
// offers to keep it in this Mac's keychain; taskbox never sees it.
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../command.ts";
import { actWords, parseAct } from "../workspace/screenact.ts";
import { act as vncAct, type Dial, open as openVnc, VncError } from "./vnc.ts";
import { boxResult, type LoadDeps, sel } from "./load.ts";
import { chooseBoxes, configOrStop, isStop, peerOrStop, type Stop, tailnetOrStop } from "./reach.ts";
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

export async function connectScreen(d: LoadDeps, id: string, box: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = (line: string, next: string) => {
    for (const l of [line, ...footer("Nothing opened.", "Nothing changed.", next)]) out(l);
    return EXIT.failed;
  };
  const r = await boxResult(d, ["workspace", "connect", id, "--screen", ...sel(box)]);
  if (isStop(r)) return stop(r.stop, r.next);
  if (r.screen !== true || typeof r.account !== "string") return stop("The box gave no account for Screen Sharing.", "Update taskbox on the box and this controller.");
  // An agent's screen: its password is kept here for workspace screen, and never shown.
  if (typeof r.password === "string") {
    const cfg = configOrStop(d);
    const which = isStop(cfg) ? cfg : chooseBoxes(cfg.config, box, false);
    if (isStop(which)) return stop(which.stop, which.next);
    const kept = keepKey(d, which[0]!.name, id, r.account, r.password);
    for (const l of [kept ?? `${id}'s screen is open as ${r.account}.`, ...footer(`${id} is ready.`, "Opened its screen.", `taskbox workspace screen ${id} shot`)]) out(l);
    return kept ? EXIT.failed : EXIT.ok;
  }
  const c = configOrStop(d);
  if (isStop(c)) return stop(c.stop, c.next);
  const chosen = chooseBoxes(c.config, box, false);
  if (isStop(chosen)) return stop(chosen.stop, chosen.next);
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return stop(ts.stop, ts.next);
  const p = peerOrStop(chosen[0]!, ts.state);
  if (isStop(p)) return stop(p.stop, p.next);
  const url = screenUrl(r.account, p.address);
  if (!url) return stop("The box's answer or its Tailscale address isn't one taskbox opens.", "Type taskbox workspace status ID.");
  const o = await d.run([OPEN, url], { limitMs: 20_000, maxBytes: 4_000 });
  if (o.code !== 0) return stop("Screen Sharing didn't open.", "Open Screen Sharing yourself, and connect to the box by its Tailscale name.");
  for (const l of [`Opened Screen Sharing to ${r.account} on ${chosen[0]!.name}. It asks that account's password, and can keep it in your keychain.`, ...footer(`${id} is ready.`, "Opened Screen Sharing.", `taskbox workspace end ${id} when you are done.`)]) out(l);
  return EXIT.ok;
}

// ---- An agent's screen: workspace screen ID ACT ----
// Each act connects to the box's Screen Sharing over Tailscale as the workspace's pool account, with
// the password the box made at its last connect --screen (kept here, the agents user's alone, at
// 600). A login refused gets a fresh password once. A shot saves a PNG beside it.

export const screensHere = (userHome: string) => join(userHome, ".taskbox", "screens");
const fileName = (box: string, id: string) => `${box.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 63) || "box"}-${id}`;

function ownFolder(dir: string): string | undefined {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return `${dir} isn't this user's own folder.`;
  chmodSync(dir, 0o700);
  return undefined;
}

// The key kept for a box's workspace, or why it couldn't be.
export function keepKey(d: Pick<LoadDeps, "userHome">, box: string, id: string, account: string, password: string): string | undefined {
  if (!ACCOUNT.test(account) || !/^[A-Za-z0-9]{24}$/.test(password)) return "The box's screen password isn't one taskbox takes.";
  const dir = screensHere(d.userHome);
  try {
    const bad = ownFolder(dir);
    if (bad) return bad;
    const path = join(dir, `${fileName(box, id)}.key`);
    writeFileSync(`${path}.tmp`, JSON.stringify({ account, password }), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    return undefined;
  } catch {
    return `The screen password couldn't be kept in ${dir}.`;
  }
}

function readKey(d: Pick<LoadDeps, "userHome">, box: string, id: string): { account: string; password: string } | undefined {
  try {
    const path = join(screensHere(d.userHome), `${fileName(box, id)}.key`);
    const st = lstatSync(path);
    const uid = process.getuid?.();
    if (!st.isFile() || (st.mode & 0o077) !== 0 || (uid !== undefined && st.uid !== uid)) return undefined;
    const v = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return typeof v.account === "string" && ACCOUNT.test(v.account) && typeof v.password === "string" && /^[A-Za-z0-9]{24}$/.test(v.password) ? { account: v.account, password: v.password } : undefined;
  } catch {
    return undefined;
  }
}

export async function screenAct(d: LoadDeps & { dialVnc?: Dial }, id: string, words: readonly string[], box: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = (line: string, next: string) => {
    for (const l of [line, ...footer("Nothing done.", "Nothing changed.", next)]) out(l);
    return EXIT.failed;
  };
  const a = parseAct(words);
  if ("why" in a) return stop(a.why, "Type taskbox workspace screen --help.");
  const c = configOrStop(d);
  if (isStop(c)) return stop(c.stop, c.next);
  const chosen = chooseBoxes(c.config, box, false);
  if (isStop(chosen)) return stop(chosen.stop, chosen.next);
  const name = chosen[0]!.name;
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return stop(ts.stop, ts.next);
  const p = peerOrStop(chosen[0]!, ts.state);
  if (isStop(p)) return stop(p.stop, p.next);
  if (!TS_ADDRESS.test(p.address)) return stop("The box's Tailscale address isn't one taskbox opens.", "Type taskbox self check.");
  const fresh = async (): Promise<{ account: string; password: string } | Stop> => {
    const r = await boxResult(d, ["workspace", "connect", id, "--screen", "--box", name]);
    if (isStop(r)) return r;
    if (r.screen !== true || typeof r.account !== "string" || typeof r.password !== "string") return { stop: `${id} has no agent screen on ${name}.`, next: `taskbox workspace status ${id}` };
    const bad = keepKey(d, name, id, r.account, r.password);
    return bad ? { stop: bad, next: "Check the agents user's ~/.taskbox folder." } : { account: r.account, password: r.password };
  };
  let key: { account: string; password: string } | Stop = readKey(d, name, id) ?? (await fresh());
  for (let i = 0; i < 2; i++) {
    if (isStop(key)) return stop(key.stop, key.next);
    try {
      const v = await openVnc({ host: p.address, user: key.account, password: key.password, ...(d.dialVnc ? { dial: d.dialVnc } : {}) });
      try {
        const done = await vncAct(v, a);
        if (done.png) {
          const dir = screensHere(d.userHome);
          const bad = ownFolder(dir);
          if (bad) return stop(bad, "Check the agents user's ~/.taskbox folder.");
          const path = join(dir, `${fileName(name, id)}.png`);
          writeFileSync(`${path}.tmp`, done.png, { mode: 0o600 });
          renameSync(`${path}.tmp`, path);
          for (const l of [`Saved the frame at ${path}, ${v.width} by ${v.height}. Its pixels are the points move and click take.`, ...footer(`${id}'s screen.`, "Saved a frame.", `taskbox workspace screen ${id} click X Y`)]) out(l);
        } else for (const l of [`${id}: ${actWords(a)}.`, ...footer(`${id}'s screen.`, `${actWords(a)[0]!.toUpperCase()}${actWords(a).slice(1)}.`, `taskbox workspace screen ${id} shot`)]) out(l);
        return EXIT.ok;
      } finally {
        v.close();
      }
    } catch (e) {
      const err = e as VncError;
      if (err instanceof VncError && err.auth && i === 0) {
        key = await fresh();
        continue;
      }
      return stop(`${id}'s screen: ${err instanceof VncError ? err.message : "the connection failed"}.`, `taskbox workspace status ${id}`);
    }
  }
  return stop(`${id}'s screen refused its login.`, `taskbox workspace status ${id}`);
}
