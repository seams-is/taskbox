// The direct path's key exchange (tls.ts): taskbox's listener options and its client options agree on TLS 1.3 with
// X25519MLKEM768, read off the wire, and a classical client is refused. getEphemeralKeyInfo can't show it: Bun names
// only X25519 and the NIST curves there (tls_socket_functions.rs) and gives {} for any other group. So a relay reads
// the plaintext hellos: the groups the client offers and the one the server picks (RFC 8446 4.1.2, 4.1.3, 4.2.7, 4.2.8).
import { describe, expect, test } from "bun:test";
import { createServer, connect as tcp, type Socket } from "node:net";
import { connect } from "node:tls";
import { GROUP, makeIdentity, peek, pinnedSession, serverTls } from "../src/shell/tls.ts";

const X25519MLKEM768 = 0x11ec; // IANA TLS Supported Groups
const X25519 = 0x001d;

// The first handshake message in bytes from one side: a ClientHello's supported_groups, or a ServerHello's
// key_share group. undefined until the whole first record has arrived.
function hello(b: Buffer): { type: number; groups: number[] } | undefined {
  if (b.length < 5 || b.length < 5 + b.readUInt16BE(3)) return undefined;
  const type = b[5]!;
  let i = 9 + 2 + 32; // record header, handshake header, legacy_version, random
  i += 1 + b[i]!; // legacy_session_id
  if (type === 1) {
    i += 2 + b.readUInt16BE(i); // cipher_suites
    i += 1 + b[i]!; // legacy_compression_methods
  } else i += 2 + 1; // cipher_suite, legacy_compression_method
  const end = i + 2 + b.readUInt16BE(i);
  for (i += 2; i < end; i += 4 + b.readUInt16BE(i + 2)) {
    const ext = b.readUInt16BE(i);
    if (type === 2 && ext === 0x0033) return { type, groups: [b.readUInt16BE(i + 4)] };
    if (type === 1 && ext === 0x000a) {
      const groups: number[] = [];
      for (let j = i + 6; j < i + 6 + b.readUInt16BE(i + 4); j += 2) groups.push(b.readUInt16BE(j));
      return { type, groups: groups.filter((g) => (g & 0x0f0f) !== 0x0a0a) }; // without GREASE (RFC 8701)
    }
  }
  return { type, groups: [] };
}

// A TCP relay to port that keeps the first bytes each way.
async function relay(port: number) {
  const seen = { client: Buffer.alloc(0), server: Buffer.alloc(0) };
  const socks: Socket[] = [];
  const r = createServer((c) => {
    const s = tcp(port, "127.0.0.1");
    socks.push(c, s);
    const keep = (side: "client" | "server", d: Buffer) => {
      if (seen[side].length < 1 << 16) seen[side] = Buffer.concat([seen[side], d]);
    };
    c.on("data", (d: Buffer) => (keep("client", d), s.write(d)));
    s.on("data", (d: Buffer) => (keep("server", d), c.write(d)));
    for (const [a, b] of [[c, s], [s, c]] as const) {
      a.on("end", () => b.end());
      a.on("error", () => b.destroy());
    }
  });
  await new Promise<void>((ok) => r.listen(0, "127.0.0.1", ok));
  return {
    port: (r.address() as { port: number }).port,
    offered: () => hello(seen.client),
    picked: () => hello(seen.server),
    close: () => (socks.forEach((s) => s.destroy()), r.close()),
  };
}

// A handshake from a plain node:tls client with these options: the protocol, or the error's code.
const handshake = (port: number, o: object) =>
  new Promise<string>((done) => {
    const c = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ...o });
    c.once("secureConnect", () => (done(c.getProtocol() ?? "?"), c.destroy()));
    c.once("error", (e: NodeJS.ErrnoException) => done(e.code ?? e.message));
  });

describe("post-quantum key exchange", () => {
  const id = makeIdentity(Date.now());
  const listen = () => Bun.serve({ hostname: "127.0.0.1", port: 0, tls: serverTls(id), fetch: () => new Response("hi") });

  test("taskbox's client and listener use TLS 1.3 with X25519MLKEM768 and nothing else", async () => {
    expect(GROUP).toBe("X25519MLKEM768");
    const s = listen();
    const r = await relay(s.port!);
    const session = pinnedSession(id.der, id.der);
    try {
      const res = await fetch(`https://127.0.0.1:${r.port}/`, { session });
      expect(await res.text()).toBe("hi");
      expect({ offered: r.offered(), picked: r.picked() }).toEqual({ offered: { type: 1, groups: [X25519MLKEM768] }, picked: { type: 2, groups: [X25519MLKEM768] } });
    } finally {
      session.close();
      r.close();
      s.stop(true);
    }
  });

  test("first contact (peek) offers only X25519MLKEM768 too", async () => {
    const s = listen();
    const r = await relay(s.port!);
    try {
      expect(await peek("127.0.0.1", r.port, AbortSignal.timeout(5_000))).toBe(id.der);
      expect({ offered: r.offered(), picked: r.picked() }).toEqual({ offered: { type: 1, groups: [X25519MLKEM768] }, picked: { type: 2, groups: [X25519MLKEM768] } });
    } finally {
      r.close();
      s.stop(true);
    }
  });

  test("the listener refuses a client offering only classical X25519, or TLS 1.2", async () => {
    const s = listen();
    try {
      expect(await handshake(s.port!, { ecdhCurve: "X25519" })).toBe("ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE");
      expect(await handshake(s.port!, { maxVersion: "TLSv1.2" })).toBe("ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION");
      // The same listener takes a hybrid offer: the refusals are the group and version, not the client.
      expect(await handshake(s.port!, { ecdhCurve: "X25519MLKEM768" })).toBe("TLSv1.3");
      const classical = new Bun.FetchSession({ tls: { rejectUnauthorized: false, ...{ ecdhCurve: "X25519" } } });
      try {
        await expect(fetch(`https://127.0.0.1:${s.port}/`, { session: classical })).rejects.toThrow();
      } finally {
        classical.close();
      }
    } finally {
      s.stop(true);
    }
  });

  test("the relay reads a classical pick as one", async () => {
    // Shows the reading isn't fixed on one answer: a listener without taskbox's options, a client offering X25519.
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: id.key, cert: id.cert }, fetch: () => new Response("hi") });
    const r = await relay(s.port!);
    try {
      expect(await handshake(r.port, { ecdhCurve: "X25519" })).toBe("TLSv1.3");
      expect(r.picked()).toEqual({ type: 2, groups: [X25519] });
    } finally {
      r.close();
      s.stop(true);
    }
  });
});
