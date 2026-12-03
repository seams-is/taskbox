// The approver key signs every workspace step. The box pins it in root's own file, so a PR can change
// taskbox.json's key but never the trusted one. A new key needs a yes at the screen or the pinned key's statement.
import { createHash } from "node:crypto";
import { guard, settings } from "./copy/index.ts";

// The only type whose signature carries the user-presence flag the box checks, so the only one
// that can sign a step.
export const APPROVER_KEY_TYPES = ["sk-ecdsa-sha2-nistp256@openssh.com"] as const;
// Workspace statements use their own namespace, so a signature on one can never pass as the other.
export const APPROVER_NAMESPACE = "taskbox-approver";

function sshStrings(blob: Buffer): Buffer[] | undefined {
  const out: Buffer[] = [];
  let at = 0;
  while (at < blob.length) {
    if (at + 4 > blob.length || out.length >= 8) return undefined;
    const n = blob.readUInt32BE(at);
    at += 4;
    if (n > blob.length - at) return undefined;
    out.push(blob.subarray(at, at + n));
    at += n;
  }
  return out;
}

// The blob must parse whole as the named type, not only match the line's shape.
export function approverKeyProblem(v: unknown): string | undefined {
  const shape = settings.approverKeyShape;
  if (typeof v !== "string" || v.length > 1000) return shape;
  const m = /^([a-z0-9@.-]+) ([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m || !(APPROVER_KEY_TYPES as readonly string[]).includes(m[1]!)) return shape;
  const type = m[1]!;
  const blob = Buffer.from(m[2]!, "base64");
  if (blob.toString("base64") !== m[2]) return shape;
  const s = sshStrings(blob);
  if (!s || s[0]?.toString("latin1") !== type) return settings.approverKeyNotSkKey(shape, type);
  const point = (b: Buffer | undefined) => b !== undefined && b.length === 65 && b[0] === 4;
  const app = (b: Buffer | undefined) => b !== undefined && /^ssh:[\x21-\x7e]{0,60}$/.test(b.toString("latin1"));
  const curve = s[1]?.toString("latin1") === "nistp256";
  const ok = s.length === 4 && curve && point(s[2]) && app(s[3]);
  return ok ? undefined : settings.approverKeyNotSkKey(shape, type);
}

export const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

// As ssh-keygen -l shows it.
export function fingerprint(key: string): string {
  const b64 = key.split(" ")[1] ?? "";
  return `SHA256:${createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "")}`;
}

export type KeyChange = { statement: string; signature: string };
const B64URL = /^[A-Za-z0-9_-]{1,8192}$/;

export function keyChangeProblem(v: unknown): string | undefined {
  const shape = settings.approverKeyChangeShape;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return shape;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "signature,statement") return shape;
  return typeof o.statement === "string" && B64URL.test(o.statement) && typeof o.signature === "string" && B64URL.test(o.signature) ? undefined : shape;
}

// gen moves on with every change, so a statement works once: after A to B then B to A, the old
// A-to-B statement never gets back in.
export function keyChangeText(box: string, gen: number, from: string, key: string): string {
  return `${JSON.stringify({ v: 1, box, do: "approver", gen, from, key })}\n`;
}

export type Verifier = (o: { key: string; namespace: string; message: string; signature: string }) => Promise<boolean>;

// "bad" is a pin taskbox can't read, which is never taken for no key.
export type Pin =
  | { state: "none" }
  | { state: "pinned"; key: string; gen: number; cleared: string[] }
  | { state: "cleared"; gen: number; cleared: string[] }
  | { state: "bad" };

export type ApproverPlan =
  | { change: "none" }
  | { change: "same"; key: string }
  | { change: "first"; key: string; fingerprint: string; gen: number; cleared: string[] }
  | { change: "rotate"; key: string; fingerprint: string; from: string; gen: number; cleared: string[] }
  // The pin stays, so a later key still needs the old one's statement.
  | { change: "off"; from: string }
  | { refuse: string };

const RESET = guard.approverResetHint;

export async function approverPlan(pin: Pin, next: string | undefined, change: KeyChange | undefined, box: string | undefined, verify: Verifier): Promise<ApproverPlan> {
  if (pin.state === "bad") return next === undefined ? { change: "none" } : { refuse: guard.approverPinUnreadable(RESET) };
  if (pin.state === "none") return next === undefined ? { change: "none" } : { change: "first", key: next, fingerprint: fingerprint(next), gen: 1, cleared: [] };
  if (pin.state === "cleared") {
    if (next === undefined) return { change: "none" };
    // A cleared key stays out: whoever has the lost controller has it.
    if (pin.cleared.includes(fingerprint(next))) return { refuse: guard.approverKeyWasCleared(fingerprint(next)) };
    return { change: "first", key: next, fingerprint: fingerprint(next), gen: pin.gen + 1, cleared: pin.cleared };
  }
  const from = fingerprint(pin.key);
  if (next === undefined) return { change: "off", from };
  if (next === pin.key) return { change: "same", key: next };
  const refuse = (why: string): ApproverPlan => ({ refuse: guard.approverKeyChangeRefused(fingerprint(next), why, from, RESET) });
  if (change === undefined) return refuse(guard.approverChangeNoStatement);
  if (box === undefined) return refuse(guard.approverChangeNoBoxId);
  const text = Buffer.from(change.statement, "base64url").toString("utf8");
  if (text !== keyChangeText(box, pin.gen, from, next)) return refuse(guard.approverChangeStatementWrong(pin.gen));
  const signature = Buffer.from(change.signature, "base64url").toString("utf8");
  if (!/^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+-----END SSH SIGNATURE-----\n?$/.test(signature)) return refuse(guard.approverChangeNotSsh);
  let good = false;
  try {
    good = await verify({ key: pin.key, namespace: APPROVER_NAMESPACE, message: text, signature });
  } catch {
    good = false;
  }
  return good ? { change: "rotate", key: next, fingerprint: fingerprint(next), from, gen: pin.gen + 1, cleared: pin.cleared } : refuse(guard.approverChangeSignatureBad);
}

export function approverLine(p: ApproverPlan): string | undefined {
  if ("refuse" in p) return undefined;
  if (p.change === "first") return guard.approverPlanFirst(p.fingerprint);
  if (p.change === "rotate") return guard.approverPlanRotate(p.from, p.fingerprint);
  if (p.change === "off") return guard.approverPlanOff(p.from);
  return undefined;
}

export const ROTATE_ASK = guard.rotateAsk;
export const rotateConfirmed = (fp: string, answer: string) => answer.trim() === fp.slice(-6);

// The settings' key only while it is the pinned one. Every trust decision goes through here, and a
// test holds src to it.
export function trustedKey(settingsKey: string | undefined, pin: Pin): string | undefined {
  return settingsKey !== undefined && pin.state === "pinned" && pin.key === settingsKey ? settingsKey : undefined;
}
