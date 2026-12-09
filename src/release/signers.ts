// Two keys with separate roles. The release key (signers/allowed_signers, Touch ID) signs releases and nothing
// else. The root key (signers/root_key, an offline ed25519 key) signs a change of the release key and nothing
// else: a transition carried in a release, which each Mac takes CHANGE_WAIT_MS after it first sees it
// (src/shell/update/). The root key itself never changes by an update.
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
export const ROOT_KEY = "signers/root_key";
export const ROOT = "taskbox-root"; // the root key's principal and namespace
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

// The root key's one line in signers/root_key: taskbox-root namespaces="taskbox-root" ssh-ed25519 AAAA... a note.
const ROOT_LINE = /^taskbox-root namespaces="taskbox-root" ssh-ed25519 ([A-Za-z0-9+/]+={0,2})( [\x20-\x7e]{0,80})?$/;
// The root key a root_key file pins: its line, "" for none, or undefined for a file taskbox doesn't read.
export function rootOf(text: string): string | undefined {
  const lines = signerLines(text);
  if (lines.length > 1 || lines.some((l) => !ROOT_LINE.test(l))) return undefined;
  return lines[0] ?? "";
}
// The key itself, so two lines with different notes pin the same key.
export const rootKeyOf = (line: string) => ROOT_LINE.exec(line)?.[1] ?? "";
