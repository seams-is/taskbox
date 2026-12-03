// The sign-in link is a bearer secret until approved: whoever opens it first takes the box into their
// tailnet. So it never goes in an event, a log, an op record or a plain file, and anything short of
// the pinned tailnet puts the old sign-in back. On another tailnet the box logs out of it first.
import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isObj, readOwnedJson, writeOwnedText, type WriteRules } from "./core/rootfile.ts";
import type { Sys } from "./sys.ts";
import { github } from "./copy/index.ts";

// Tailscale's ways for the box to take or offer routes, which taskbox keeps off.
export const TAILSCALE_OFF = ["--accept-routes=false", "--exit-node=", "--advertise-routes=", "--advertise-exit-node=false", "--advertise-connector=false"];

export const LOGIN = /^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]{6,40}$/;
export const WAIT_MS = 10 * 60_000;
export const POLL_MS = 5_000;
// Ten minutes each to drain, to approve and to come online, and a rollback's few.
export const TS_ROTATE_MS = 45 * 60_000;
const TAILNET = /^[A-Za-z0-9][A-Za-z0-9.@_-]{0,252}$/;
export type TsPhase = "drafting" | "authorising" | "reconnecting" | "checking";

export interface TsDeps {
  sys: Pick<Sys, "run" | "now" | "sleep">;
  tailscale: string;
  socket: string;
  tag: string;
  hostname: string;
  pinFile: string;
  rootUid?: number;
  chown?: WriteRules["chown"];
  say(line: string): void;
  phase(p: TsPhase, text?: string): void;
  event(type: string, text: string, data?: Record<string, string | number | boolean>): void;
  live?(): boolean;
}

export interface TsBox {
  drain(): Promise<string | undefined>;
  vmsGone(): Promise<boolean>;
  resume(): Promise<void>;
  // tailscaled's socket closed to every account but root.
  lock(): Promise<string | undefined>;
  unlock(): Promise<void>;
  // Restarted, so no connection from before the lock is left.
  restart(): Promise<string | undefined>;
  stop(): Promise<string | undefined>;
  start(): Promise<string | undefined>;
  stateFile: string;
}
export const STATE_FILE = "tailscaled.state";
export const BACKUP_FILE = "tailscaled.state.before-rotation";
export const DRAIN_MS = 10 * 60_000;

export const tailnetPinPath = (stateDir: string) => join(stateDir, "tailnet.json");
// Tailscale SSH off and shields up until the tailnet is proved the pinned one, so a box that joined
// someone else's tailnet takes no connection there.
export const upArgs = (tag: string, hostname: string) => ["up", "--force-reauth", "--ssh=false", "--shields-up", "--accept-dns=false", ...TAILSCALE_OFF, `--advertise-tags=${tag}`, `--hostname=${hostname}`, "--timeout=5s"];
export const SSH_ON = ["set", "--ssh", "--shields-up=false"];

type Status = { state: string; url?: string; tailnet?: string; node?: string; online: boolean };
// The whole answer never leaves this function.
export async function tsStatus(d: Pick<TsDeps, "sys" | "tailscale" | "socket">): Promise<Status | undefined> {
  const r = await d.sys.run(d.tailscale, [`--socket=${d.socket}`, "status", "--json"], { timeoutMs: 15_000 }).catch(() => undefined);
  if (!r || r.code !== 0) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(r.stdout);
  } catch {
    return undefined;
  }
  if (!isObj(v)) return undefined;
  const self = isObj(v.Self) ? v.Self : {};
  const tn = isObj(v.CurrentTailnet) ? v.CurrentTailnet.Name : undefined;
  return {
    state: typeof v.BackendState === "string" && /^[A-Za-z]{1,20}$/.test(v.BackendState) ? v.BackendState : "unknown",
    ...(typeof v.AuthURL === "string" && LOGIN.test(v.AuthURL) ? { url: v.AuthURL } : {}),
    ...(typeof tn === "string" && TAILNET.test(tn) ? { tailnet: tn } : {}),
    ...(typeof self.PublicKey === "string" && /^nodekey:[0-9a-f]{64}$/.test(self.PublicKey) ? { node: self.PublicKey } : {}),
    online: self.Online === true,
  };
}

export function readTailnetPin(path: string, rootUid = 0): string | undefined {
  const r = readOwnedJson(path, { owner: rootUid, max: 1024 }, (v) => (isObj(v) && v.v === 1 && typeof v.tailnet === "string" && TAILNET.test(v.tailnet) ? { tailnet: v.tailnet } : "not a tailnet pin"));
  return r.kind === "ok" ? r.value.tailnet : undefined;
}

// Called only at install's Tailscale step. A rotation never pins a tailnet.
export async function pinTailnet(d: Pick<TsDeps, "sys" | "tailscale" | "socket" | "pinFile" | "rootUid" | "chown">): Promise<string | undefined> {
  const have = readTailnetPin(d.pinFile, d.rootUid);
  if (have) return have;
  const st = await tsStatus(d);
  if (st?.state !== "Running" || !st.tailnet) return undefined;
  writeOwnedText(d.pinFile, `${JSON.stringify({ v: 1, tailnet: st.tailnet })}\n`, { mode: 0o644, owner: d.rootUid ?? 0, ...(d.chown ? { chown: d.chown } : {}) });
  return st.tailnet;
}

const AT_BOX = github.tsAtBox;

export async function rotateTailscale(d: TsDeps & TsBox, give: (url: string) => Promise<void> | void): Promise<number> {
  const ended = () => d.live !== undefined && !d.live();
  d.phase("drafting");
  const st = await tsStatus(d);
  if (!st) return (d.say(github.tsStatusUnreadable), 1);
  if (st.state !== "Running" || !st.tailnet || !st.node) return (d.say(github.tsNotRunning(st.state, AT_BOX)), 1);
  const pin = readTailnetPin(d.pinFile, d.rootUid);
  if (pin === undefined) return (d.say(github.tsNotPinned), 1);
  if (pin !== st.tailnet) return (d.say(github.tsWrongTailnet(st.tailnet, pin)), 1);
  let drained = false;
  let locked = false;
  let reauthed = false;
  let done = 1;
  try {
    // The job VMs first, so none runs while the link exists.
    const dw = await d.drain();
    if (dw) return (d.say(github.tsCouldntDrain(dw)), 1);
    drained = true;
    d.phase("drafting", github.tsStoppingVms);
    for (const stop = d.sys.now() + DRAIN_MS; !(await d.vmsGone()); ) {
      if (ended()) return (d.say(github.tsEndedBeforeVms), 1);
      if (d.sys.now() >= stop) return (d.say(github.tsVmsDidntStop), 1);
      await d.sys.sleep(POLL_MS);
    }
    const lw = await d.lock();
    if (lw) return (d.say(github.tsSocketNotLocked(lw)), 1);
    locked = true;
    const rw = await d.restart();
    if (rw) return (d.say(github.tsNotRestarted(rw, AT_BOX)), 1);
    if (!(await back(d, pin, 60_000))) return (d.say(github.tsDidntComeBack(AT_BOX)), 1);
    try {
      copyFileSync(d.stateFile, join(d.stateFile, "..", BACKUP_FILE));
      chmodSync(join(d.stateFile, "..", BACKUP_FILE), 0o600);
    } catch (e) {
      return (d.say(github.tsStateNotCopied(String((e as Error)?.message ?? e).slice(0, 80))), 1);
    }
    if (ended()) return (d.say(github.tsEndedNothingChanged), 1);
    reauthed = true;
    // Its output names the link: it is read from status instead, and never kept.
    await d.sys.run(d.tailscale, [`--socket=${d.socket}`, ...upArgs(d.tag, d.hostname)], { timeoutMs: 20_000 }).catch(() => undefined);
    let url: string | undefined;
    for (let i = 0; i < 10 && !url; i++) {
      url = (await tsStatus(d))?.url;
      if (!url) await d.sys.sleep(1000);
    }
    if (!url) return (d.say(github.tsNoLink), 1);
    await give(url);
    d.phase("authorising");
    let now: Status | undefined;
    for (const stop = d.sys.now() + WAIT_MS; ; ) {
      if (ended()) return (d.say(github.tsEndedBeforeApproved), 1);
      now = await tsStatus(d);
      if (now?.state === "Running" && now.tailnet && now.tailnet !== pin) return await elsewhere(d);
      if (now?.state === "Running" && !now.url) break;
      if (d.sys.now() >= stop) return (d.say(github.tsNotApproved), 1);
      await d.sys.sleep(POLL_MS);
    }
    d.phase("reconnecting");
    for (const stop = d.sys.now() + WAIT_MS; !now?.online; ) {
      if (d.sys.now() >= stop) return (d.say(github.tsNotOnline), 1);
      await d.sys.sleep(POLL_MS);
      now = await tsStatus(d);
      if (now?.tailnet && now.tailnet !== pin) return await elsewhere(d);
    }
    d.phase("checking");
    if (!now?.tailnet || now.tailnet !== pin) return await elsewhere(d);
    const on = await d.sys.run(d.tailscale, [`--socket=${d.socket}`, ...SSH_ON], { timeoutMs: 20_000 }).catch(() => undefined);
    if (on?.code !== 0) return (d.say(github.tsSshNotOn), 1);
    const changed = now.node !== undefined && now.node !== st.node;
    d.event("key.rotated", github.tsRotatedEvent(changed ? github.tsRotatedEventNewKey : ""), { key: "tailscale", newNodeKey: changed });
    d.say(changed ? github.tsRotated : github.tsRotatedSameKey);
    done = 0;
    return 0;
  } finally {
    if (done !== 0 && reauthed) await rollBack(d, pin);
    rmSync(join(d.stateFile, "..", BACKUP_FILE), { force: true });
    if (locked) await d.unlock();
    if (drained) await d.resume();
  }
}

async function back(d: TsDeps, pin: string, ms: number): Promise<boolean> {
  for (const stop = d.sys.now() + ms; ; ) {
    const s = await tsStatus(d);
    if (s?.state === "Running" && s.online && s.tailnet === pin) return true;
    if (d.sys.now() >= stop) return false;
    await d.sys.sleep(POLL_MS);
  }
}

// Logged out at once, before anything on that tailnet reaches the box.
async function elsewhere(d: TsDeps): Promise<number> {
  await d.sys.run(d.tailscale, [`--socket=${d.socket}`, "logout"], { timeoutMs: 20_000 }).catch(() => undefined);
  d.event("key.refused", github.tsRefusedEvent, { key: "tailscale" });
  d.say(github.tsRefused);
  return 1;
}

async function rollBack(d: TsDeps & TsBox, pin: string): Promise<void> {
  const copy = join(d.stateFile, "..", BACKUP_FILE);
  let have = false;
  try {
    have = lstatSync(copy).isFile();
  } catch {}
  const stopped = have ? await d.stop() : github.tsNoCopyOfState;
  if (!stopped) {
    try {
      copyFileSync(copy, d.stateFile);
      chmodSync(d.stateFile, 0o600);
    } catch {}
  }
  const started = await d.start();
  if (!stopped && !started && (await back(d, pin, 2 * 60_000))) {
    d.event("key.kept", github.tsKeptEvent, { key: "tailscale" });
    d.say(github.tsKept);
    return;
  }
  d.event("key.failed", github.tsFailedEvent, { key: "tailscale" });
  d.say(github.tsFailed(AT_BOX));
}

// The controller signs a per-request X25519 public key into the request. X25519, HKDF-SHA256 over
// the op's id, then AES-256-GCM: only the controller's private half opens it.
export const SEAL_KEY = /^[A-Za-z0-9_-]{43}$/;
const INFO = Buffer.from("taskbox tailscale sign-in");
const pubOf = (b64url: string): KeyObject => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64url }, format: "jwk" });
const aesKey = (shared: Buffer, salt: string) => Buffer.from(hkdfSync("sha256", shared, Buffer.from(salt), INFO, 32));

export function seal(to: string, salt: string, text: string, rand: (n: number) => Buffer = randomBytes): string {
  const eph = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: pubOf(to) });
  const iv = rand(12);
  const c = createCipheriv("aes-256-gcm", aesKey(shared, salt), iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  const ephX = Buffer.from((eph.publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url");
  return Buffer.concat([ephX, iv, c.getAuthTag(), ct]).toString("base64url");
}

// The public key goes on the line as --seal KEY, and a word that starts with "-" reads as a flag: about 1 key in 64
// in base64url, which the box's shell refused as "--seal needs key". Such a key is made again.
export function sealPair(): { pub: string; priv: KeyObject } {
  for (;;) {
    const k = generateKeyPairSync("x25519");
    const pub = (k.publicKey.export({ format: "jwk" }) as { x: string }).x;
    if (!pub.startsWith("-")) return { pub, priv: k.privateKey };
  }
}
export function openSealed(priv: KeyObject, salt: string, sealed: string): string | undefined {
  try {
    const b = Buffer.from(sealed, "base64url");
    if (b.length < 32 + 12 + 16 + 1 || b.length > 400) return undefined;
    const shared = diffieHellman({ privateKey: priv, publicKey: pubOf(b.subarray(0, 32).toString("base64url")) });
    const d = createDecipheriv("aes-256-gcm", aesKey(shared, salt), b.subarray(32, 44));
    d.setAuthTag(b.subarray(44, 60));
    return Buffer.concat([d.update(b.subarray(60)), d.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}
