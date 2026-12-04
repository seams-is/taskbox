// A security key's SSH signatures (PROTOCOL.sshsig, PROTOCOL.u2f): decoded, and checked in process for a
// P-256 key line (signsInProcess). skKeyProblem says whether a key line is one such key.
import { createHash, createPublicKey, verify as ecVerify } from "node:crypto";

export const SK = "sk-ecdsa-sha2-nistp256@openssh.com";

export interface Sshsig {
  blob: Buffer; // as a key line's second field decodes
  namespace: string;
  reserved: Buffer;
  alg: string; // sha256 or sha512 over the message
  ecdsa: Buffer; // r and s as mpints
  flags: number; // 1: the user was present; 4: verified
  counter: Buffer; // 4 bytes
}

function reader(b: Buffer) {
  let off = 0;
  const take = (n: number) => {
    if (off + n > b.length) throw new Error("short");
    return b.subarray(off, (off += n));
  };
  return { take, str: () => take(take(4).readUInt32BE(0)), done: () => off === b.length };
}

export function rsOf(ecdsa: Buffer): { r: Buffer; s: Buffer } | undefined {
  try {
    const rs = reader(ecdsa);
    const int = (v: Buffer) => {
      let i = 0;
      while (i < v.length - 1 && v[i] === 0) i++;
      const t = v.subarray(i);
      if (t.length > 32) throw new Error("long");
      return Buffer.concat([Buffer.alloc(32 - t.length), t]);
    };
    const r = int(rs.str());
    const s = int(rs.str());
    return rs.done() ? { r, s } : undefined;
  } catch {
    return undefined;
  }
}

export function parseSshsig(armoured: string | Uint8Array): Sshsig | undefined {
  const text = typeof armoured === "string" ? armoured : new TextDecoder().decode(armoured);
  const m = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)-----END SSH SIGNATURE-----\n?$/.exec(text);
  if (!m) return undefined;
  try {
    const outer = reader(Buffer.from(m[1]!.replace(/\n/g, ""), "base64"));
    if (outer.take(6).toString("latin1") !== "SSHSIG" || outer.take(4).readUInt32BE(0) !== 1) return undefined;
    const blob = outer.str();
    const namespace = outer.str().toString("latin1");
    const reserved = outer.str();
    const alg = outer.str().toString("latin1");
    const sig = reader(outer.str());
    if (!outer.done()) return undefined;
    if (sig.str().toString("latin1") !== SK) return undefined;
    const ecdsa = sig.str();
    const flags = sig.take(1)[0]!;
    const counter = sig.take(4);
    if (!sig.done()) return undefined;
    return { blob: Buffer.from(blob), namespace, reserved: Buffer.from(reserved), alg, ecdsa: Buffer.from(ecdsa), flags, counter: Buffer.from(counter) };
  } catch {
    return undefined;
  }
}

// ssh-keygen -Y verify accepts a signature whatever its flags, so taskbox reads them here.
export function skFlags(armoured: string | Uint8Array, namespace?: string): number | undefined {
  const p = parseSshsig(armoured);
  return p && (namespace === undefined || p.namespace === namespace) ? p.flags : undefined;
}

export const signatureKey = (armoured: string): string | undefined => parseSshsig(armoured)?.blob.toString("base64");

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

// Why v isn't one sk-ecdsa-sha2-nistp256@openssh.com key line (type and base64, no comment), or undefined.
export function skKeyProblem(v: unknown): string | undefined {
  const shape = "not one ssh public key line of type sk-ecdsa-sha2-nistp256@openssh.com with no comment";
  if (typeof v !== "string" || v.length > 1000) return shape;
  const m = /^([a-z0-9@.-]+) ([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m || m[1] !== SK) return shape;
  const type = m[1]!;
  const blob = Buffer.from(m[2]!, "base64");
  if (blob.toString("base64") !== m[2]) return shape;
  const s = sshStrings(blob);
  if (!s || s[0]?.toString("latin1") !== type) return `${shape}. Its base64 isn't a ${type} key`;
  const point = (b: Buffer | undefined) => b !== undefined && b.length === 65 && b[0] === 4;
  const app = (b: Buffer | undefined) => b !== undefined && /^ssh:[\x21-\x7e]{0,60}$/.test(b.toString("latin1"));
  const curve = s[1]?.toString("latin1") === "nistp256";
  const ok = s.length === 4 && curve && point(s[2]) && app(s[3]);
  return ok ? undefined : `${shape}. Its base64 isn't a ${type} key`;
}

// A signature by key over message under namespace, checked in process. presence: the user-present flag is needed.
export function signsInProcess(key: string, message: string | Uint8Array, armoured: string, namespace: string, presence = true): boolean {
  const p = parseSshsig(armoured);
  if (!p || p.blob.toString("base64") !== key.split(" ")[1] || p.namespace !== namespace || (presence && (p.flags & 0x01) === 0)) return false;
  if (p.alg !== "sha512" && p.alg !== "sha256") return false;
  try {
    const k = { o: 0 };
    const str = () => {
      const n = p.blob.readUInt32BE(k.o);
      if (k.o + 4 + n > p.blob.length) throw new Error("short");
      const v = p.blob.subarray(k.o + 4, k.o + 4 + n);
      k.o += 4 + n;
      return v;
    };
    if (str().toString("latin1") !== SK || str().toString("latin1") !== "nistp256") return false;
    const q = str();
    const app = str();
    if (q.length !== 65 || q[0] !== 4) return false;
    const len = (v: Buffer) => Buffer.concat([Buffer.from([v.length >>> 24, (v.length >>> 16) & 255, (v.length >>> 8) & 255, v.length & 255]), v]);
    const digest = createHash(p.alg).update(message).digest();
    const signed = Buffer.concat([Buffer.from("SSHSIG"), len(Buffer.from(p.namespace, "latin1")), len(p.reserved), len(Buffer.from(p.alg)), len(digest)]);
    const sk = Buffer.concat([createHash("sha256").update(app).digest(), Buffer.from([p.flags]), p.counter, createHash("sha256").update(signed).digest()]);
    const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: q.subarray(1, 33).toString("base64url"), y: q.subarray(33).toString("base64url") }, format: "jwk" });
    const rs = rsOf(p.ecdsa);
    return rs !== undefined && ecVerify("sha256", sk, { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.concat([rs.r, rs.s]));
  } catch {
    return false;
  }
}
