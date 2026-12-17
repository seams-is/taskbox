// This Mac's device key: a P-256 key made in the Secure Enclave by Apple's sc_auth, used through Apple's
// ssh-keygen and its Secure Enclave provider. It is presence-free, so the
// background process can sign every read and answer; it says which Mac signed, never that a person was there.
// The handle file names the enclave key and holds no secret: copied to another Mac it signs nothing.
import { NAME } from "./dev.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import type { RunResult, Runner } from "./run.ts";
import { type Handover, handoverOf } from "./handover.ts";
import { parseSshsig, signsInProcess, skKeyProblem } from "./sshsig.ts";
import { say } from "../copy/copy.ts";
import { appProblem, type AppTrust } from "./update/app.ts";

export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const SC_AUTH = "/usr/sbin/sc_auth";
export const SK_PROVIDER = "/usr/lib/ssh-keychain.dylib";
export const IOREG = "/usr/sbin/ioreg";
export const PEER_NS = "taskbox-peer";
// The person key: a second Secure Enclave key, made by Taskbox.app with the access control .userPresence, so
// each signature needs Touch ID or this Mac's login password, and every Mac can make one. Only the app signs
// with it (person.ts, app/Sources/PersonKey.swift), and only the app reads it, from its protected keychain.
export const PERSON_ARG = "--person-key";
const SIGN_MS = 20_000;
const SIGN_TRIES = 2;
const LOCKED_MS = 10_000;
// A new device key's label: taskbox-device, or taskbox-dev-device in a dev build, then a random tag, so no two
// keys share one: ssh-keygen -K names its files by label, and a dev build's keys are never the install's.
export const deviceLabel = (): string => `${NAME}-device-${randomBytes(4).toString("hex")}`;

export interface DeviceKey {
  key: string; // "sk-ecdsa-sha2-nistp256@openssh.com <base64>"
  // An armoured SSH signature, under taskbox-peer unless another namespace is named (tls.ts TLS_NS).
  sign(message: string, namespace?: string): Promise<string>;
}

// A signature by this key over these bytes, under taskbox-peer. In process: P-256 over PROTOCOL.sshsig.
export const verify = (key: string, message: string, armoured: string): boolean => signsInProcess(key, message, armoured, PEER_NS, false);

// The key in dir, or a new one made there; or why the Secure Enclave can't be used.
// A new key is made only while this Mac is unlocked. While it's locked, macOS keeps the keychain locked and
// doesn't publish a new Secure Enclave key to it, so ssh-keygen can neither list nor sign with the key sc_auth
// just made (sc_auth itself still shows it). So it waits for the unlock, and a make the lock cut short is tried
// again after it.
export async function enclaveKey(run: Runner, dir: string, o: { uid: number; clock: Pick<Clock, "sleep">; log(text: string): void }): Promise<DeviceKey | { why: string }> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const handle = join(dir, "device");
  for (let told = false; !existsSync(`${handle}.pub`); ) {
    if (await locked(run, o.uid)) {
      if (!told) o.log(say("key.locked"));
      told = true;
      await o.clock.sleep(LOCKED_MS);
      continue;
    }
    const made = await makeKey(run, dir, handle, deviceLabel());
    if (made && !(await locked(run, o.uid))) return { why: made };
  }
  const key = readFileSync(`${handle}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  if (skKeyProblem(key)) return { why: say("key.not-enclave", { handle }) };
  // One sign at a time, and a sign that fails is tried once more. While signs ran side by side (a log being
  // followed, the 15 s peer reads, replies), Apple's provider now and then gave back exit 0 and a signature that
  // didn't check, or exit 255. A retried sign is said in the log with what came back; a timed-out one isn't retried.
  let turn: Promise<unknown> = Promise.resolve();
  const signOnce = (message: string, namespace: string) => run([SSH_KEYGEN, "-Y", "sign", "-n", namespace, "-f", handle], { limitMs: SIGN_MS, maxBytes: 8_000, stdin: new TextEncoder().encode(message), env: { SSH_SK_PROVIDER: SK_PROVIDER } });
  return {
    key,
    sign(message, namespace = PEER_NS) {
      const mine = turn.then(async () => {
        let r = await signOnce(message, namespace);
        for (let tries = 1; ; tries++) {
          if (r.code === 0 && signsInProcess(key, message, r.stdout, namespace, false)) return r.stdout;
          if (r.timedOut || tries >= SIGN_TRIES) break;
          o.log(say("key.signed-again", { what: signedWhat(r) }));
          r = await signOnce(message, namespace);
        }
        throw new Error(say("key.didnt-sign", { what: signedWhat(r) }));
      });
      turn = mine.catch(() => undefined);
      return mine;
    },
  };
}

// What a sign that didn't check gave back, for the log: its exit and ssh-keygen's last words (exit 255 is any
// failure of sig_sign in ssh-keygen.c, most often the provider's sk_sign refusing), or the signature's
// flags and counter (neither is secret) when it parsed but didn't check, so a provider fault can be told apart.
function signedWhat(r: RunResult): string {
  if (r.timedOut) return say("key.sign-timeout", { s: String(SIGN_MS / 1000) });
  // Its last two lines: the provider's own error (CryptoTokenKit's), then ssh-keygen's "Signing (stdin) failed".
  const said = r.stderr.split("\n").map((l) => l.trim()).filter((l) => l && !/^Signing data on standard input/.test(l)).slice(-2).join(" / ").slice(0, 300);
  if (r.code !== 0) return say("key.sign-exit", { code: String(r.code), said: said || say("words.said-nothing") });
  const p = parseSshsig(r.stdout);
  return p ? say("key.sign-unchecked", { flags: String(p.flags), counter: String(p.counter.readUInt32BE(0)) }) : say("key.sign-unreadable", { bytes: String(r.stdout.length) });
}

// This Mac's person key, as the app at app prints it (Taskbox --person-key): its line, and changed when it isn't
// the key pinned for this Mac, which the person must accept in the app first. undefined when the app can't say.
// No file is read for it: a key put in this account's files is never taken. A second line says what became of
// the key from before rc.6, while its handover to this one isn't done (handover.ts).
// app is the one the running engine is inside, and a release checks its signature right before it runs it: an
// app that isn't Taskbox signed by taskbox's team is never asked (update/app.ts appProblem).
export type PersonAnswer = { key: string; changed?: true; handover?: Handover };
export async function appPersonKey(run: Runner, app: string, home: string, o: { trust: AppTrust; log?(line: string): void }): Promise<PersonAnswer | undefined> {
  const why = await appProblem(run, app, o.trust);
  if (why) return void o.log?.(say("key.app-unsigned", { app, why }));
  const r = await run([join(app, "Contents", "MacOS", "Taskbox"), PERSON_ARG], { limitMs: 30_000, maxBytes: 4_000, env: { HOME: home } }).catch(() => undefined);
  const lines = r?.code === 0 ? r.stdout.trim().split("\n") : [];
  const w = (lines[0] ?? "").trim().split(/\s+/);
  const changed = w[0] === "changed";
  const key = w.slice(changed ? 1 : 0, changed ? 3 : 2).join(" ");
  const handover = handoverOf(lines[1]);
  return skKeyProblem(key) ? undefined : { key, ...(changed ? { changed } : {}), ...(handover ? { handover } : {}) };
}

// This Mac's person key as the app last said it. Read again only while it may change (there is none yet, it is
// changed, or its handover is due), at most once a minute: each read runs the app. A read the app asks for
// (recheck, after the person accepts a key or hands one over) goes at once.
export const PERSON_EVERY_MS = 60_000;
export class PersonReader {
  now?: PersonAnswer;
  private reading?: Promise<void>;
  private last = -Infinity;
  constructor(private read: () => Promise<PersonAnswer | undefined>, private clock: () => number, private every = PERSON_EVERY_MS) {}
  again(force = false): Promise<void> {
    if (this.reading) return this.reading;
    if (!force && this.clock() - this.last < this.every) return Promise.resolve();
    this.last = this.clock();
    return (this.reading = this.read().then((k) => void (this.now = k)).finally(() => (this.reading = undefined)));
  }
}

// What the person key adds to a turn's facts: what it shows (a changed key, a handover due while a Mac is
// paired), and a read again while either lasts, which the reader keeps to once a minute.
export function personFailing(reader: PersonReader, signing: boolean): ("person-key" | "person-handover")[] {
  const changed = !!reader.now?.changed;
  if (changed || signing) void reader.again();
  return [...(changed ? ["person-key" as const] : []), ...(signing ? ["person-handover" as const] : [])];
}

// Presence-free (-t none), so the background process can sign. The label is new (deviceLabel), so the one key
// listed under it is the one made just now, and a failure deletes it rather than leave it in the Secure Enclave.
async function makeKey(run: Runner, dir: string, handle: string, label: string): Promise<string | undefined> {
  const listed = async () => {
    const r = await run([SC_AUTH, "list-ctk-identities"], { limitMs: 30_000, maxBytes: 200_000 });
    return r.code === 0 ? labelHashes(r.stdout, label) : undefined;
  };
  const failed = async (why: string) => {
    const hashes = await listed();
    if (!hashes) return say("key.left", { why, label });
    const left: string[] = [];
    for (const h of hashes) if ((await run([SC_AUTH, "delete-ctk-identity", "-h", h], { limitMs: 30_000, maxBytes: 64_000 })).code !== 0) left.push(h);
    return left.length ? say("key.left-delete", { why, commands: left.map((h) => say("key.delete-command", { hash: h })).reduce((a, b) => say("words.and-also", { a, b })) }) : why;
  };
  const r = await run([SC_AUTH, "create-ctk-identity", "-l", label, "-k", "p-256-ne", "-t", "none"], { limitMs: 60_000, maxBytes: 64_000 });
  if (r.code !== 0) return failed(say("key.make-failed", { code: String(r.code) }));
  const made = (await listed()) ?? [];
  if (made.length !== 1) return failed(made.length ? say("key.made-many", { n: made.length, label }) : say("key.made-none", { label }));
  const tmp = mkdtempSync(join(dir, "export-"));
  try {
    // -K writes every key the provider holds into the folder it runs in, a file per label, and asks before it
    // writes over one: other keys can share a label, so it is told yes. Only this key's pair is kept.
    const got = await run([SSH_KEYGEN, "-w", SK_PROVIDER, "-K", "-N", ""], { limitMs: 60_000, maxBytes: 64_000, cwd: tmp, stdin: new TextEncoder().encode("y\n".repeat(1000)), env: { SSH_SK_PROVIDER: SK_PROVIDER, SSH_ASKPASS: "/usr/bin/true", SSH_ASKPASS_REQUIRE: "force" } });
    if (got.code !== 0) return await failed(say("key.unreadable", { code: String(got.code) }));
    const lineOf = (f: string) => readFileSync(join(tmp, f), "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
    const pub = readdirSync(tmp).find((f) => f.endsWith(".pub") && !skKeyProblem(lineOf(f)) && pointHash(lineOf(f)) === made[0]);
    if (!pub) return await failed(say("key.unlisted"));
    writeFileSync(join(dir, "made"), `${made[0]}\n`, { mode: 0o600 });
    renameSync(join(tmp, pub.slice(0, -4)), handle);
    renameSync(join(tmp, pub), `${handle}.pub`);
    return undefined;
  } catch (e) {
    rmSync(handle, { force: true });
    rmSync(join(dir, "made"), { force: true });
    return await failed(say("key.cant-keep", { dir, why: e instanceof Error ? e.message : String(e) }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Whether this user's screen is locked, from ioreg's console sessions. Unknown counts as unlocked.
async function locked(run: Runner, uid: number): Promise<boolean> {
  let line = "";
  // The root entry runs to hundreds of KB; only the one line of console sessions is kept.
  const r = await run([IOREG, "-n", "Root", "-d1"], { limitMs: 10_000, maxBytes: 64_000, onLine: (l) => void (l.includes('"IOConsoleUsers" =') && (line = l)) });
  return r.code === 0 && screenLocked(line, uid);
}

// ioreg's console sessions line, "IOConsoleUsers" = ({...},{...}): a {} per session, naming its user and, while
// its screen is locked, "CGSSessionScreenIsLocked"=Yes. Braces inside quoted names don't count.
export function screenLocked(line: string, uid: number): boolean {
  const sessions: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" && depth++ === 0) from = i;
    else if (c === "}" && --depth === 0) sessions.push(line.slice(from, i + 1));
  }
  const mine = sessions.find((d) => new RegExp(`"kCGSSessionUserIDKey"=${uid}\\b`).test(d));
  return mine !== undefined && /"CGSSessionScreenIsLocked"=Yes\b/.test(mine);
}

// The 40-hex hashes sc_auth list-ctk-identities shows for keys with this label.
export function labelHashes(out: string, label: string): string[] {
  const hashes = new Set<string>();
  for (const line of out.split("\n").slice(0, 1000)) {
    const w = line.trim().split(/\s+/);
    if (!w.includes(label)) continue;
    const h = w.filter((x) => /^[0-9A-Fa-f]{40}$/.test(x));
    if (h.length === 1) hashes.add(h[0]!.toUpperCase());
  }
  return [...hashes];
}

// The hash sc_auth names a key by: SHA-1 of its EC point.
export function pointHash(key: string): string {
  const blob = Buffer.from(key.split(" ")[1]!, "base64");
  let at = 0;
  const next = () => {
    const n = blob.readUInt32BE(at);
    const v = blob.subarray(at + 4, at + 4 + n);
    at += 4 + n;
    return v;
  };
  next();
  next();
  return createHash("sha1").update(next()).digest("hex").toUpperCase();
}
