// The direct path's key exchange (tls.ts): taskbox's listener options and its client options agree on TLS 1.3 with
// X25519MLKEM768, read off the wire, and a classical client is refused. getEphemeralKeyInfo can't show it: Bun names
// only X25519 and the NIST curves there (tls_socket_functions.rs) and gives {} for any other group. So a relay reads
// the plaintext hellos: the groups the client offers and the one the server picks (RFC 8446 4.1.2, 4.1.3, 4.2.7, 4.2.8).
import { describe, expect, test } from "bun:test";
import { relay, X25519, X25519MLKEM768 } from "./tls-relay.ts";
import { connect } from "node:tls";
import { GROUP, makeIdentity, peek, pinnedSession, serverTls } from "../src/shell/tls.ts";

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
