// The signature is checked outside the nonces lock; then, under it, the nonce must still match and is
// rotated before this returns. So an apply that fails or crashes can't leave the word good for a
// second use, two requests at once can't both pass, and no ssh-keygen runs while the lock is held.
import type { VerifyDeps } from "../workspace/approval.ts";
import { currentNonce, readNonces, rotated, updateNonces } from "./nonces.ts";
import type { WriteRules } from "./rootfile.ts";
import { type Checked, checkSigned, Verified, type Want } from "./statement.ts";

const STALE = "The statement's nonce isn't the box's current one: another signed request applied first.";

export async function consumeSigned(d: VerifyDeps, o: { word: string; keys: readonly string[]; installId: string; now: number; want: Want; nonces: string; rootUid?: number; chown?: WriteRules["chown"] }): Promise<Checked> {
  const snap = readNonces(o.nonces, o.rootUid ?? 0);
  const r = await checkSigned(d, { word: o.word, keys: o.keys, installId: o.installId, now: o.now, want: o.want, nonce: (subject) => (snap.kind === "ok" ? currentNonce(snap.value, subject) : undefined) });
  if (!r.ok) return r;
  return updateNonces(o.nonces, { ...(o.rootUid !== undefined ? { rootUid: o.rootUid } : {}), ...(o.chown ? { chown: o.chown } : {}) }, (s): { state: typeof s; out: Checked } => {
    if (currentNonce(s, r.statement.subject) !== r.statement.nonce) return { state: s, out: { ok: false, code: "stale-state", why: STALE, signer: Verified.signer(r.signer) } };
    return { state: rotated(s, r.statement.subject, o.now).state, out: r };
  });
}
