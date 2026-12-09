// The release keys a box pins change only through a transition carried in a release: signed by every key the
// box pins now, not revoked, and seen by the box for CHANGE_WAIT_MS before it is taken (src/shell/update/).
// A box pins one or two keys; a release signed by any of them is taken. So one key, or one signature, can sign
// releases but never change the keys, and a change made in secret is seen in time to revoke it.
import { createHash } from "node:crypto";
import { compareVersions, signerFingerprint, signerLines, signersProblem, VERSION } from "../release.ts";

// The words this module prints.
const words = {
  signerChangeOldKeys: "its old keys aren't the ones this box pins",
  signerChangeFromLater: (version: string) => `it applies from ${version}, after this release`,
  signerChangeNoKey: "it leaves no key pinned",
  signerChangeNothing: "it changes nothing",
} as const;

export const CHANGE_WAIT_MS = 7 * 86_400_000;
export const TRANSITION = "signers/transition.json";
export const TRANSITION_SIG = "signers/transition.json.sig";
export const REVOKE = "signers-revoke.json"; // a release asset, with its .sig
const FP = /^SHA256:[A-Za-z0-9+/]{43}$/;

export interface Transition {
  v: 1;
  type: "signers";
  old: string[]; // fingerprints, sorted
  new: string[];
  fromVersion: string;
}
export interface Revoke {
  v: 1;
  type: "revoke";
  transition: string; // SHA-256 of the transition's text
}

const oneLine = (text: string) => text.length <= 8192 && text.endsWith("\n") && text.indexOf("\n") === text.length - 1;
const keysOf = (o: object) => Object.keys(o).sort().join(",");

export function parseTransition(text: string): Transition | undefined {
  if (!oneLine(text)) return undefined;
  let t: Transition;
  try {
    t = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!t || typeof t !== "object" || Array.isArray(t) || keysOf(t) !== "fromVersion,new,old,type,v") return undefined;
  if (t.v !== 1 || t.type !== "signers" || typeof t.fromVersion !== "string" || !VERSION.test(t.fromVersion)) return undefined;
  if (!Array.isArray(t.old) || !t.old.every((f) => typeof f === "string" && FP.test(f)) || t.old.length < 1 || t.old.length > 2) return undefined;
  if (!Array.isArray(t.new) || !t.new.every((l) => typeof l === "string") || signersProblem(`${t.new.join("\n")}\n`)) return undefined;
  return t;
}

export function parseRevoke(text: string): Revoke | undefined {
  if (!oneLine(text)) return undefined;
  try {
    const r = JSON.parse(text) as Revoke;
    return r && typeof r === "object" && keysOf(r) === "transition,type,v" && r.v === 1 && r.type === "revoke" && /^[0-9a-f]{64}$/.test(r.transition) ? r : undefined;
  } catch {
    return undefined;
  }
}

export const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");
const prints = (lines: string[]) => lines.map((l) => signerFingerprint(l)!).sort();

export interface Change {
  adds: string[];
  removes: string[];
  kept: string[]; // in both old and new
  newText: string;
}

// Its old must be the pin exactly.
export function changeOf(pinned: string, t: Transition, version: string): Change | string {
  const now = prints(signerLines(pinned));
  if (JSON.stringify([...t.old].sort()) !== JSON.stringify(now)) return words.signerChangeOldKeys;
  if (compareVersions(t.fromVersion, version) > 0) return words.signerChangeFromLater(t.fromVersion);
  const next = prints(t.new);
  if (!next.length) return words.signerChangeNoKey;
  const adds = next.filter((f) => !now.includes(f));
  const removes = now.filter((f) => !next.includes(f));
  if (!adds.length && !removes.length) return words.signerChangeNothing;
  return { adds, removes, kept: now.filter((f) => next.includes(f)), newText: `${t.new.join("\n")}\n` };
}

// The signatures of a transition, one per key that signs it, as ssh-keygen -Y sign writes each, one after another.
const ARMOUR = /-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+?-----END SSH SIGNATURE-----\n?/g;
export const signaturesIn = (text: string): string[] => (text.match(ARMOUR) ?? []).slice(0, 4);
