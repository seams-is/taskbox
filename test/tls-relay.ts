// A TCP relay that reads the plaintext TLS hellos: the groups a client offers and the one the server picks (RFC 8446
// 4.1.2, 4.1.3, 4.2.7, 4.2.8). Shared by test/tls-pq.test.ts and test/go-peer.test.ts.
import { createServer, connect as tcp, type Socket } from "node:net";

export const X25519MLKEM768 = 0x11ec; // IANA TLS Supported Groups
export const X25519 = 0x001d;

// The first handshake message in bytes from one side: a ClientHello's supported_groups, or a ServerHello's
// key_share group. undefined until the whole first record has arrived.
export function hello(b: Buffer): { type: number; groups: number[] } | undefined {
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
export async function relay(port: number) {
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
