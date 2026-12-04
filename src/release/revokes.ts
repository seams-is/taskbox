// The list's SHA-256 is in the release's signed statement, so a list that is gone, or another list,
// is seen. Each list holds every revoke before it, so a box that can't read a release's list takes
// nothing from that release, and a key add waits until a read finds no revoke.
import { createHash } from "node:crypto";
import type { Statement } from "../release.ts";
import { type Pending, type SignerState, waitingOf } from "./signers.ts";

// The words this module prints.
const words = {
  revokeListNamesNone: (version: string) => `${version}'s statement names no revoke list`,
  revokeListNotReadable: (version: string) => `${version}'s revoke list can't be read`,
  revokeListNotNamed: (version: string) => `${version}'s revoke list isn't the one its statement names`,
  revokeListNotUnderstood: (version: string) => `${version}'s revoke list isn't one taskbox reads`,
  signerChangeRevoked: "the signer change was revoked",
} as const;

export const REVOKES = "signers-revokes.json";
export const REVOKES_MAX = 128 * 1024;
const SHA = /^[0-9a-f]{64}$/;

export interface RevokeList {
  v: 1;
  type: "revokes";
  transitions: string[];
}

export function revokeListText(shas: readonly string[]): string {
  return `${JSON.stringify({ v: 1, type: "revokes", transitions: [...new Set(shas)].sort() })}\n`;
}

export function parseRevokeList(text: string): RevokeList | undefined {
  if (text.length > REVOKES_MAX || !text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) return undefined;
  try {
    const r = JSON.parse(text) as RevokeList;
    if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).sort().join(",") !== "transitions,type,v") return undefined;
    if (r.v !== 1 || r.type !== "revokes" || !Array.isArray(r.transitions) || !r.transitions.every((t) => typeof t === "string" && SHA.test(t))) return undefined;
    return revokeListText(r.transitions) === text ? r : undefined;
  } catch {
    return undefined;
  }
}

export function listOf(s: Statement, bytes: Uint8Array | undefined): RevokeList | string {
  const want = s.assets[REVOKES];
  if (want === undefined) return words.revokeListNamesNone(s.version);
  if (bytes === undefined) return words.revokeListNotReadable(s.version);
  if (createHash("sha256").update(bytes).digest("hex") !== want) return words.revokeListNotNamed(s.version);
  return parseRevokeList(new TextDecoder().decode(bytes)) ?? words.revokeListNotUnderstood(s.version);
}

// A waiting change with a listed sha is dropped only when the statement's signer is a key the change
// keeps. `at` marks a good read for the change `sha`, which that change's key add waits for.
export function takeList(s: SignerState, list: RevokeList, by: string | undefined, at: number, sha?: string): { state: SignerState; said?: string } {
  const revoked = new Set([...(s.revoked ?? []), ...list.transitions]);
  const { revokeProblem: _, waiting: __, pending: ___, ...rest } = s;
  const said: string[] = [];
  const kept: Pending[] = [];
  for (const p of waitingOf(s)) {
    if (list.transitions.includes(p.sha)) {
      if (by !== undefined && p.kept.includes(by) && !p.addsDone && p.confirmed === undefined) {
        said.push(words.signerChangeRevoked);
        continue;
      }
      // Named by a list whose signer the change doesn't keep: not a good read for the add's wait.
      kept.push(p);
      continue;
    }
    kept.push(sha === undefined || p.sha === sha ? { ...p, revokeReadAt: at } : p);
  }
  return { state: { ...rest, ...(revoked.size ? { revoked: [...revoked] } : {}), ...(kept.length ? { waiting: kept } : {}) }, ...(said.length ? { said: said.join("; ") } : {}) };
}

// Kept, so status says so, and a waiting add doesn't apply.
export function listProblem(s: SignerState, why: string): SignerState {
  return { ...s, revokeProblem: why.replace(/[^\x20-\x7e]/g, " ").slice(0, 200) };
}
