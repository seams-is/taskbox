// The approval signer: a statement's bytes in, its signature out, always under taskbox-control. The statement is read strictly
// and said in words before Touch ID, the Secure Enclave key signs through ssh-keygen, and the signature is checked before it is used.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approverKeyProblem, fingerprint } from "../approver.ts";
import { CONTROL_NS, parseStatement, signsInProcess, type Statement } from "../core/statement.ts";
import { type Home, readConfig } from "./home.ts";
import type { Runner } from "./run.ts";
import { scrub } from "./scrub.ts";
import { controller } from "../copy/index.ts";

export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const SC_AUTH = "/usr/sbin/sc_auth";
export const SK_PROVIDER = "/usr/lib/ssh-keychain.dylib";
export const KEY_LABEL = "taskbox-approver";
export const SIGN_MS = 90_000;

// declined: Touch ID is refused or not given in time (exit 4); no-key: nothing here can sign;
// refused: the bytes aren't a statement this controller signs.
export type Signed = { ok: true; signature: string } | { ok: false; reason: "declined" | "no-key" | "refused"; why: string };
export type Signer = (message: Uint8Array) => Promise<Signed>;

export interface SignerDeps {
  run: Runner;
  home: Home;
  uid: number;
  say: (line: string) => void;
  ask?: (q: string) => Promise<string>;
  tty?: boolean;
  // A rotation makes the new key under the other label, so the two identities differ until the old one is deleted.
  label?: string;
}

function madeHash(h: Home): string | undefined {
  try {
    const v = readFileSync(join(h.approver, "made"), "utf8").trim();
    return /^[0-9A-F]{40}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export interface Key {
  handle: string; // the private half's file, which names the Secure Enclave key and holds no secret
  key: string;
  fingerprint: string;
}

// The key in the controller's approver folder, which must be this user's own at 0700, or why not.
// Another user (the agent user) has no such folder, so it can never sign.
export function signingKey(h: Home, uid: number): Key | { why: string } {
  try {
    const st = lstatSync(h.approver);
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) return { why: controller.signerFolderNotOwn };
  } catch {
    return { why: controller.signerNoKeyYet };
  }
  const pubs = readdirSync(h.approver).filter((f) => /^taskbox-approver-[0-9a-f]{8}\.pub$/.test(f));
  if (pubs.length !== 1) return { why: controller.signerFolderKeyCount(pubs.length) };
  const pub = join(h.approver, pubs[0]!);
  const handle = pub.slice(0, -4);
  try {
    for (const f of [pub, handle]) {
      const s = lstatSync(f);
      if (!s.isFile() || s.uid !== uid || s.size > 4096) return { why: controller.signerNotOwnKeyFile(f) };
    }
    const [type, b64] = readFileSync(pub, "utf8").trim().split(/\s+/);
    const key = `${type} ${b64}`;
    if (approverKeyProblem(key)) return { why: controller.signerKeyNotEnclave };
    return { handle, key, fingerprint: fingerprint(key) };
  } catch {
    return { why: controller.signerKeyUnreadable };
  }
}

// A statement in words, one to one: every field, each value as JSON, so two statements never read the
// same. The box is named from the bytes' install ID, by the pairing that has it. Too long to show
// whole, it isn't signed.
export const RENDER_MAX = 600;
export function render(s: Statement, boxName: string): string {
  const args = Object.keys(s.args).length ? controller.signStatementWith(JSON.stringify(s.args)) : "";
  return controller.signStatement(boxName, s.box, s.action.replace(".", " "), args, s.subject, s.at, s.nonce);
}

// The box's name comes from the pairing whose install ID the statement names; an unknown one is refused.
export function keySigner(d: SignerDeps): Signer {
  return async (message) => {
    const text = new TextDecoder().decode(message);
    const s = parseStatement(text);
    if (!s) return { ok: false, reason: "refused", why: controller.signNotStatement };
    const c = readConfig(d.home);
    const box = c.ok ? c.config.boxes.find((b) => b.installId === s.box) : undefined;
    if (!box) return { ok: false, reason: "refused", why: controller.signUnpairedBox };
    const line = render(s, box.name);
    if (line.length > RENDER_MAX || /[^\x20-\x7e]/.test(line)) return { ok: false, reason: "refused", why: controller.signTooLong };
    const k = signingKey(d.home, d.uid);
    if ("why" in k) return { ok: false, reason: "no-key", why: k.why };
    d.say(line);
    d.say(controller.signTouchIdNext);
    const r = await d.run([SSH_KEYGEN, "-Y", "sign", "-n", CONTROL_NS, "-f", k.handle], { limitMs: SIGN_MS, maxBytes: 8_000, stdin: message, env: { SSH_SK_PROVIDER: SK_PROVIDER } });
    if (r.timedOut) return { ok: false, reason: "declined", why: controller.signTouchIdTimeout };
    // The signature must be this key's, over these bytes, under taskbox-control, with presence set.
    if (r.code !== 0 || !signsInProcess(k.key, message, r.stdout, CONTROL_NS)) return { ok: false, reason: "declined", why: controller.signDeclined };
    return { ok: true, signature: r.stdout };
  };
}

export const grouped = (fp: string) => `SHA256:${fp.replace(/^SHA256:/, "").match(/.{1,4}/g)!.join(" ")}`;

export function labelHashes(out: string, label = KEY_LABEL): string[] {
  const hashes = new Set<string>();
  for (const line of out.split("\n").slice(0, 1000)) {
    const w = line.trim().split(/\s+/);
    if (!w.includes(label)) continue;
    const h = w.filter((x) => /^[0-9A-Fa-f]{40}$/.test(x));
    if (h.length === 1) hashes.add(h[0]!.toUpperCase());
  }
  return [...hashes];
}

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

export async function makeKey(d: SignerDeps): Promise<Key | { why: string }> {
  const LABEL = d.label ?? KEY_LABEL;
  const have = signingKey(d.home, d.uid);
  if ("key" in have) return have;
  mkdirSync(d.home.approver, { recursive: true, mode: 0o700 });
  chmodSync(d.home.approver, 0o700);
  const list = async () => {
    const r = await d.run([SC_AUTH, "list-ctk-identities"], { limitMs: 30_000, maxBytes: 200_000 });
    return r.code === 0 ? labelHashes(r.stdout, LABEL) : undefined;
  };
  for (const f of readdirSync(d.home.approver)) if (/^export-/.test(f)) rmSync(join(d.home.approver, f), { recursive: true, force: true });
  let ids = await list();
  if (!ids) return { why: controller.scAuthCantList };
  // An identity this controller didn't make may have been made with no Touch ID (-t none), which
  // nothing here can tell from its listing. It is never adopted: after a typed yes it is deleted and
  // made again with -t bio.
  const mine = madeHash(d.home);
  const strangers = ids.filter((h) => h !== mine);
  if (strangers.length) {
    d.say(controller.strangersHold(strangers.length === 1 ? controller.strangersOne : controller.strangersMany(strangers.length), LABEL));
    if (!d.tty || !d.ask || (await d.ask(controller.strangersAsk(strangers.length === 1 ? controller.strangersIt : controller.strangersThem))).trim() !== "yes") return { why: controller.strangersInTheWay(LABEL) };
    for (const h of strangers) {
      const del = await d.run([SC_AUTH, "delete-ctk-identity", "-h", h], { limitMs: 30_000, maxBytes: 64_000 });
      if (del.code !== 0) return { why: controller.scAuthCantDelete(h) };
    }
    ids = ids.filter((h) => h === mine);
  }
  if (!ids.length) {
    d.say("Making this Mac's signing key in its Secure Enclave. Touch ID asks once now, and again each time you approve something.");
    const made = await d.run([SC_AUTH, "create-ctk-identity", "-l", LABEL, "-k", "p-256-ne", "-t", "bio"], { limitMs: SIGN_MS, maxBytes: 64_000 });
    if (made.code !== 0) return { why: controller.scAuthCantMake(scrub(made.stderr || made.stdout, 160) || controller.signExit(made.code)) };
    const after = (await list()) ?? [];
    const fresh = after.filter((h) => !ids!.includes(h));
    if (fresh.length !== 1) return { why: controller.scAuthMadeButLists(after.length, LABEL) };
    writeFileSync(join(d.home.approver, "made"), `${fresh[0]}\n`, { mode: 0o600 });
    ids = fresh;
  }
  if (ids.length !== 1) return { why: controller.scAuthListsMany(ids.length, LABEL) };
  const want = ids[0]!;
  // ssh-keygen -K writes every key the provider has into the folder it runs in: a fresh one, so
  // nothing is written over. Only the pair whose point is that identity's is kept.
  const tmp = mkdtempSync(join(d.home.approver, "export-"));
  chmodSync(tmp, 0o700);
  try {
    // -K asks for a security key's PIN, which the Secure Enclave doesn't have: an askpass that answers
    // nothing gives it the empty PIN, so no prompt reaches the terminal.
    const got = await d.run([SSH_KEYGEN, "-w", SK_PROVIDER, "-K", "-N", ""], { limitMs: SIGN_MS, maxBytes: 64_000, cwd: tmp, env: { SSH_SK_PROVIDER: SK_PROVIDER, SSH_ASKPASS: "/usr/bin/true", SSH_ASKPASS_REQUIRE: "force" } });
    if (got.code !== 0) return { why: controller.sshKeygenCantRead(scrub(got.stderr || got.stdout, 160) || controller.signExit(got.code)) };
    const found = readdirSync(tmp)
      .filter((f) => f.endsWith(".pub"))
      .filter((f) => {
        const line = readFileSync(join(tmp, f), "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
        return !approverKeyProblem(line) && pointHash(line) === want;
      });
    if (found.length !== 1) return { why: controller.sshKeygenKeyCount(found.length, LABEL) };
    const to = join(d.home.approver, `${KEY_LABEL}-${want.slice(0, 8).toLowerCase()}`);
    renameSync(join(tmp, found[0]!.slice(0, -4)), to);
    renameSync(join(tmp, found[0]!), `${to}.pub`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return signingKey(d.home, d.uid);
}
