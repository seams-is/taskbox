// TLS on the direct path (direct.ts): this machine's TLS key, a self-signed certificate for it, and the statement
// that binds the certificate to the device key. TLS 1.3 with a P-256 key and SSHSIG, so any OS can do the same.
//
// The TLS key is software, in a 0600 file beside the device key: the TLS stack can't use a hardware key. What makes it
// this machine's is the device key's signature over a statement naming the certificate, sent in /v1/hello and in a
// pairing ask. A peer pins the certificate only once that statement checks and the pairing code (which covers the
// device key) matches on both screens, so a machine in the middle with its own certificate shows another code.
// After pairing, the certificate is the only trust anchor for that peer (ca), and checkServerIdentity refuses any
// other, so no name or IP is checked or needed in it.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { connect, type PeerCertificate } from "node:tls";
import { say } from "../copy/copy.ts";
import type { DeviceKey } from "./keys.ts";
import { signatureKey, signsInProcess, SK } from "./sshsig.ts";

// The namespace the device key signs a TLS statement under: never a message between machines (keys.ts PEER_NS).
export const TLS_NS = "taskbox-tls";
export const TLS_FILE = "tls.pem"; // in the device key's folder (store.ts paths.key)
export const CERT_MAX = 4096; // a certificate's DER bytes: this one is about 400

// The key exchange, on both sides: TLS 1.3 with only the hybrid post-quantum group X25519MLKEM768, so a recorded
// session can't be opened later by a quantum computer. Both ends are taskbox on the same Bun, so there is no
// classical fallback: a client offering only X25519 is refused. Bun hands ecdhCurve to BoringSSL's
// SSL_CTX_set1_groups_list (bun-usockets openssl.c); its own tls options take the version as a number, node:tls
// (peek) as a name.
export const GROUP = "X25519MLKEM768";
const KEX = { ecdhCurve: GROUP, minVersion: 0x0304 };
export const serverTls = (id: TlsIdentity) => ({ key: id.key, cert: id.cert, ...KEX });

export interface TlsIdentity {
  key: string; // PEM, PKCS#8
  cert: string; // PEM
  der: string; // the certificate's DER, base64: what a statement names and a peer pins
}

// --- A self-signed certificate, in DER, signed with node:crypto (RFC 5280; no subprocess, no openssl) -------------

const len = (n: number): Buffer => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const oid = (hex: string) => tlv(0x06, Buffer.from(hex, "hex"));
const ECDSA_SHA256 = "2a8648ce3d040302"; // 1.2.840.10045.4.3.2
const COMMON_NAME = "550403"; // 2.5.4.3
const BASIC_CONSTRAINTS = "551d13"; // 2.5.29.19
// RFC 5280 4.1.2.5: UTCTime through 2049, GeneralizedTime from 2050.
const time = (d: Date): Buffer => {
  const s = d.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(s.slice(2))) : tlv(0x18, Buffer.from(s));
};

// A P-256 key and a certificate for it, valid from a day back (a peer's clock may be behind) for 100 years.
// key: a key of its own to certify (tests: a second certificate for one key), else a new one.
export function makeIdentity(now: number, key?: string): TlsIdentity {
  const privateKey = key ? createPrivateKey(key) : generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  const publicKey = createPublicKey(privateKey);
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01; // positive and not zero-led
  const name = seq(tlv(0x31, seq(oid(COMMON_NAME), tlv(0x0c, Buffer.from("taskbox")))));
  const from = new Date(now - 24 * 3600_000);
  const until = new Date(from);
  until.setUTCFullYear(from.getUTCFullYear() + 100);
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // v3
    tlv(0x02, serial),
    seq(oid(ECDSA_SHA256)),
    name,
    seq(time(from), time(until)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    // Its own trust anchor, as openssl req -x509 makes one: CA true, critical.
    tlv(0xa3, seq(seq(oid(BASIC_CONSTRAINTS), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([0xff]))))))),
  );
  const der = seq(tbs, seq(oid(ECDSA_SHA256)), tlv(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey)));
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, cert: pemOf(der.toString("base64")), der: der.toString("base64") };
}

// not copy: PEM armour
export const pemOf = (der: string): string => `-----BEGIN CERTIFICATE-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;

// The identity in file, or a new one made there when there is no file. Only a missing file makes one: a file that
// can't be read, or doesn't hold a key and its certificate, is an error to report (TlsUnreadable), never replaced,
// since peers pinned its certificate. A new one is written whole: a fresh temp file (never through a link), fsynced,
// renamed over, and the folder fsynced.
export class TlsUnreadable extends Error {}
export function tlsIdentity(file: string, now: number): TlsIdentity {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new TlsUnreadable(say("tls.unreadable", { file, why: (e as Error).message }));
    return writeIdentity(file, makeIdentity(now));
  }
  try {
    const key = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n/.exec(text)?.[0];
    const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n/.exec(text)?.[0];
    if (key && cert) {
      const x = new X509Certificate(cert);
      if (createPublicKey(key).export({ type: "spki", format: "der" }).equals(x.publicKey.export({ type: "spki", format: "der" }))) return { key, cert, der: x.raw.toString("base64") };
    }
  } catch {}
  throw new TlsUnreadable(say("tls.damaged", { file }));
}

function writeIdentity(file: string, made: TlsIdentity): TlsIdentity {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${made.key}${made.cert}`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  const d = openSync(dir, "r");
  try {
    fsyncSync(d);
  } finally {
    closeSync(d);
  }
  return made;
}

// --- The statement: the device key says which certificate is this machine's --------------------------------------

export interface Statement {
  m: string; // {v, kind: "tls", machine, cert, at}, exactly as signed
  s: string; // its armoured SSH signature, under TLS_NS
}

export async function statementOf(key: DeviceKey, machine: string, der: string, at: number): Promise<Statement> {
  const m = JSON.stringify({ v: 1, kind: "tls", machine, cert: der, at });
  return { m, s: await key.sign(m, TLS_NS) };
}

// The device key that signed st, if st names this machine and exactly this certificate; else undefined.
export function boundKey(st: unknown, machine: string, der: string): string | undefined {
  if (!st || typeof st !== "object") return undefined;
  const { m, s } = st as Statement;
  if (typeof m !== "string" || typeof s !== "string" || m.length > 2 * CERT_MAX || s.length > 4000) return undefined;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(m) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (v?.v !== 1 || v.kind !== "tls" || v.machine !== machine || v.cert !== der) return undefined;
  const b64 = signatureKey(s);
  const key = b64 ? `${SK} ${b64}` : undefined;
  return key && signsInProcess(key, m, s, TLS_NS, false) ? key : undefined;
}

// The certificate a statement names, unchecked: what boundKey is then asked about.
export function statedCert(st: unknown): string | undefined {
  const m = st && typeof st === "object" ? (st as Statement).m : undefined;
  if (typeof m !== "string" || m.length > 2 * CERT_MAX) return undefined;
  try {
    const c = (JSON.parse(m) as Record<string, unknown>)?.cert;
    return typeof c === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(c) ? c : undefined;
  } catch {
    return undefined;
  }
}

// --- Dialling ----------------------------------------------------------------------------------------------------

const raw = (c: PeerCertificate | undefined): Buffer | undefined => (c && Buffer.isBuffer(c.raw) && c.raw.length > 0 && c.raw.length <= CERT_MAX ? c.raw : undefined);

// The certificate a TLS server at ip:port presents, read without trusting it: first contact only (Add a machine),
// whose statement then binds it to a device key before anything is sent that matters.
export function peek(ip: string, port: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: ip, port, rejectUnauthorized: false, ecdhCurve: GROUP, minVersion: "TLSv1.3" });
    const done = (f: () => void) => {
      signal.removeEventListener("abort", stop);
      s.destroy();
      f();
    };
    const stop = () => done(() => reject(signal.reason ?? new Error(say("tls.timed-out"))));
    signal.addEventListener("abort", stop, { once: true });
    s.once("secureConnect", () => {
      const c = raw(s.getPeerCertificate());
      done(() => (c ? resolve(c.toString("base64")) : reject(new Error(say("tls.no-cert")))));
    });
    s.once("error", (e) => done(() => reject(e)));
  });
}

const fingerprint = (der: string | Buffer) => createHash("sha256").update(typeof der === "string" ? Buffer.from(der, "base64") : der).digest("hex");

// One fetch session per pinned certificate: it trusts only that certificate, and checks once per connection
// (checkServerIdentity on the session; on a request it would open and close a connection each time), then reuses
// the connection. Bounded: past SESSIONS_MAX the oldest is closed.
export const SESSIONS_MAX = 64;
const FetchSession = Bun.FetchSession;
type Session = InstanceType<typeof FetchSession>;
// A session trusting ca as its one anchor, and then only the certificate want: Pinned gives both the one pinned.
// Apart for tests, which show the second check runs by trusting one certificate and wanting another.
export function pinnedSession(ca: string, want: string): Session {
  const w = Buffer.from(want, "base64");
  return new FetchSession({
    tls: {
      ...KEX,
      ca: pemOf(ca),
      // Replaces the name check (the certificate names no host): only the pinned certificate passes.
      checkServerIdentity: (_host, cert) => (raw(cert)?.equals(w) ? undefined : new Error(say("tls.not-pinned"))),
    },
  });
}

export class Pinned {
  private sessions = new Map<string, Session>();
  session(der: string): Session {
    const k = fingerprint(der);
    const had = this.sessions.get(k);
    if (had) return had;
    const s = pinnedSession(der, der);
    this.sessions.set(k, s);
    if (this.sessions.size > SESSIONS_MAX) {
      const [oldest, o] = this.sessions.entries().next().value!;
      o.close();
      this.sessions.delete(oldest);
    }
    return s;
  }
  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
