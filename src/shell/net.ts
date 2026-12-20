// The bytes between machines: HTTP on one port, every body a signed envelope (wire.ts), and only over a network
// (network.ts) that encrypts every hop, so job logs, outputs and payloads are never readable on a LAN. Over
// Tailscale it is plain HTTP inside its WireGuard, as always; on the direct path it is HTTPS, each side's certificate
// pinned at pairing (tls.ts). taskbox listens only on this machine's addresses on a network (never 0.0.0.0),
// answers only addresses that network allows, and sends only to them.
import { say } from "../copy/copy.ts";
import { lookup } from "node:dns/promises";
import { closeSync, createReadStream, openSync, writeSync } from "node:fs";
import { Readable } from "node:stream";
import { createConnection, isIP } from "node:net";
import type { Clock } from "./clock.ts";
import type { Agent, Transport } from "./agent.ts";
import { BODY_MAX, type Envelope, PEER_PORT } from "./wire.ts";
import { OUTPUTS_MAX, sizeText, SOURCE_MAX } from "./limits.ts";
import { peek, Pinned, serverTls, type TlsIdentity } from "./tls.ts";

// A signed message that travels beside bytes rides in this header, as base64url JSON.
export const ENVELOPE_HEADER = "x-taskbox-envelope";
const toHeader = (e: Envelope) => Buffer.from(JSON.stringify(e)).toString("base64url");
function fromHeader(v: string | null): unknown {
  if (!v || v.length > 2 * BODY_MAX) return undefined;
  try {
    return JSON.parse(Buffer.from(v, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

const streamOf = (file: string) => {
  const s = createReadStream(file);
  return Readable.toWeb(s) as unknown as ReadableStream<Uint8Array>;
};

// A body read as text, refused past max: a peer can't make this Mac hold more than a message's worth.
async function textOf(r: Request | Response, max: number): Promise<string | undefined> {
  if (Number(r.headers.get("content-length") ?? 0) > max) return undefined;
  const parts: Uint8Array[] = [];
  let n = 0;
  if (r.body)
    for await (const b of r.body) {
      n += b.length;
      if (n > max) return undefined;
      parts.push(b);
    }
  return Buffer.concat(parts).toString("utf8");
}

// Which addresses may talk to taskbox, and be talked to: the network's (network.ts allows). Tests on loopback
// pass their own.
export type Allow = (ip: string) => boolean;

// "host" or "host:port" to its IPv4 address and port, allowed by a network. A name is looked up first (MagicDNS
// gives the tailnet address, the system's resolver a LAN one) and the address it gave is the one used.
export async function placeOf(address: string, allow: Allow): Promise<{ ip: string; port: number }> {
  const m = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(address);
  if (!m) throw new Error(say("net.not-address", { address }));
  const ip = isIP(m[1]!) ? m[1]! : (await lookup(m[1]!, { family: 4 })).address;
  if (!allow(ip)) throw new Error(say("net.off-tailnet", { mac: m[1]!, ip }));
  return { ip, port: Number(m[2] ?? PEER_PORT) };
}

// Its http base URL (Tailscale's path; the direct one is https: httpTransport).
export async function urlOf(address: string, allow: Allow): Promise<string> {
  const p = await placeOf(address, allow);
  return `http://${p.ip}:${p.port}`;
}

async function capped(r: Response): Promise<unknown> {
  if (!r.ok) throw new Error(say("net.http", { status: r.status }));
  const text = await textOf(r, BODY_MAX);
  if (text === undefined) throw new Error(say("net.too-big"));
  return JSON.parse(text);
}

// allow: every network's addresses; tls: those on the direct path. A machine with a pinned certificate (cert) is
// always reached over HTTPS pinned to it, wherever its address now points: never plain HTTP, whatever the address
// resolved to. One without is reached over HTTPS only on the direct path, and there only for hello: first contact
// reads the certificate the address presents (tls.ts peek), hands it to saw with the address it resolved to, then
// reads hello pinned to it. Pairing then checks that the device key signed it (tls.ts boundKey) before it sends
// anything that matters, and keeps that address, not a name that could later resolve elsewhere.
// plain: where plain HTTP may go, outside the direct path: only an address Tailscale is up for and lists here, so
// it travels inside WireGuard and never over the default route. Any other is refused before anything is sent.
export function httpTransport(clock: Pick<Clock, "timeout">, allow: Allow, tls: Allow = () => false, plain: Allow = () => true): Transport {
  const pinned = new Pinned();
  const at = async (address: string, path: string, cert: string | undefined, init: RequestInit, saw?: (cert: string | undefined, at: string) => void): Promise<Response> => {
    const { ip, port } = await placeOf(address, allow);
    const where = port === PEER_PORT ? ip : `${ip}:${port}`;
    let pin = cert;
    if (!pin && !tls(ip)) {
      if (!plain(ip)) throw Object.assign(new Error(say("net.tailscale-off", { address })), { code: "NOT_CARRIED" });
      saw?.(undefined, where);
      return fetch(`http://${ip}:${port}${path}`, { ...init, redirect: "error" });
    }
    // A failure on the direct path says so (peer.ts unreachedWhy): there a refusal is often Local Network or a
    // firewall, not Taskbox being quit.
    try {
      if (!pin && saw) saw((pin = await peek(ip, port, init.signal!)), where);
      if (!pin) throw Object.assign(new Error(say("net.no-pin", { address })), { code: "NO_PIN" });
      return await fetch(`https://${ip}:${port}${path}`, { ...init, redirect: "error", session: pinned.session(pin) });
    } catch (e) {
      if (e && typeof e === "object") Object.assign(e, { direct: true });
      throw e;
    }
  };
  return {
    tls: (address) => tls(address),
    probe: async (address, ms) => {
      const { ip, port } = await placeOf(address, allow);
      return new Promise((done) => {
        const s = createConnection({ host: ip, port });
        const end = (r: "open" | "refused" | "timeout") => (s.destroy(), done(r));
        const t = clock.timeout(ms);
        t.addEventListener("abort", () => end("timeout"), { once: true });
        s.once("connect", () => end("open"));
        s.once("error", (e: NodeJS.ErrnoException) => end(e.code === "ETIMEDOUT" ? "timeout" : "refused"));
      });
    },
    post: async (address, e, ms, cert) => capped(await at(address, "/v1", cert, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e), signal: clock.timeout(ms) })),
    hello: async (address, ms, saw) => capped(await at(address, "/v1/hello", undefined, { signal: clock.timeout(ms) }, saw ?? (() => {}))),
    upload: async (address, e, file, ms, cert) => capped(await at(address, "/v1/upload", cert, { method: "POST", headers: { [ENVELOPE_HEADER]: toHeader(e) }, body: streamOf(file), signal: clock.timeout(ms) })),
    download: async (address, e, file, ms, cert) => {
    const r = await at(address, "/v1/outputs", cert, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e), signal: clock.timeout(ms) });
    if (!r.ok) throw new Error(say("net.http", { status: r.status }));
    const reply = fromHeader(r.headers.get(ENVELOPE_HEADER));
    if (reply === undefined) return capped(r); // a refusal comes as a plain reply, with no bytes
    if (Number(r.headers.get("content-length") ?? 0) > OUTPUTS_MAX) throw new Error(say("bounds.outputs-too-big", { max: sizeText(OUTPUTS_MAX) }));
    const fd = openSync(file, "w", 0o600);
    try {
      let n = 0;
      if (r.body)
        for await (const b of r.body) {
          if ((n += b.length) > OUTPUTS_MAX) throw new Error(say("bounds.outputs-too-big", { max: sizeText(OUTPUTS_MAX) }));
          writeSync(fd, b);
        }
    } finally {
      closeSync(fd);
    }
    return reply;
  },
  };
}

// Answers other Macs on one address: over TLS with this machine's certificate on the direct path (tls), else plain
// HTTP inside Tailscale. Reads need pairing, like changes: only /v1/hello answers anyone on the network, with no
// work in it. A request from an address the network doesn't allow (a VM's bridge, another network) is refused.
export function serve(agent: Agent, o: { hostname: string; port?: number; allow: Allow; tls?: TlsIdentity }) {
  const { allow } = o;
  return Bun.serve({
    port: o.port ?? PEER_PORT,
    hostname: o.hostname,
    ...(o.tls ? { tls: serverTls(o.tls) } : {}),
    // A job's code can be large; every other body is read with BODY_MAX (textOf), and code only after its
    // signed message checks (agent.receiveUpload).
    maxRequestBodySize: SOURCE_MAX + BODY_MAX,
    async fetch(req, server) {
      const from = (server.requestIP(req)?.address ?? "").replace(/^::ffff:/, "");
      if (!allow(from)) return new Response(say("net.tailnet-only"), { status: 403 });
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/v1/hello") return Response.json(agent.hello(o.tls !== undefined));
      if (req.method === "POST" && path === "/v1/upload") {
        const e = fromHeader(req.headers.get(ENVELOPE_HEADER));
        if (e === undefined || !req.body) return new Response(say("net.unsigned"), { status: 400 });
        return Response.json(await agent.receiveUpload(e, req.body));
      }
      if (req.method !== "POST" || (path !== "/v1" && path !== "/v1/outputs")) return new Response(say("net.not-found"), { status: 404 });
      let body: unknown;
      try {
        const text = await textOf(req, BODY_MAX);
        if (text === undefined) return new Response(say("fetch.too-big"), { status: 413 });
        body = JSON.parse(text);
      } catch {
        return new Response(say("socket.not-json"), { status: 400 });
      }
      if (path === "/v1/outputs") {
        const d = await agent.receiveDownload(body);
        if (!d.file) return Response.json(d.reply);
        return new Response(streamOf(d.file), { headers: { [ENVELOPE_HEADER]: toHeader(d.reply), "content-type": "application/x-tar" } });
      }
      return Response.json(await agent.receive(body, from));
    },
  });
}

// Follows this machine's addresses on one network: a listener on each, none while it has none, and the set kept
// as addresses come and go. sync() is called after each read of the network (service.ts): for Tailscale every 15 s,
// and each turn (5 s) while a failed read is in doubt (tailnet.ts TAILSCALE_EVERY_MS); for the direct path each
// turn, from the OS's own list. One read that fails or times out isn't down: the listeners, and the log follows and
// transfers other Macs have open on them, stay until DOWN_READS reads in a row lack every address, 10 s after the
// first, as when every turn read it. tls: the direct path's listeners, which answer over TLS.
export const DOWN_READS = 3;
export function peerListener(agent: Agent, addresses: () => string[], o: { port?: number; allow: Allow; log(line: string): void; tls?: TlsIdentity }) {
  const cur = new Map<string, ReturnType<typeof serve>>();
  let missed = 0;
  let down = false; // said it isn't answering, until it answers again
  let said = "";
  const tell = (l: string) => {
    if (l !== said) o.log((said = l));
  };
  const drop = (at: string) => {
    void cur.get(at)?.stop(true);
    cur.delete(at);
  };
  const stop = () => {
    for (const at of [...cur.keys()]) drop(at);
  };
  return {
    sync(): void {
      const want = addresses();
      if (cur.size && !want.length && ++missed < DOWN_READS) return;
      missed = 0;
      const was = cur.size > 0;
      for (const at of [...cur.keys()]) if (!want.includes(at)) drop(at);
      if (!want.length) {
        if (was) tell(o.tls ? say("net.direct-stopped") : say("net.stopped-answering", { n: String(DOWN_READS) }));
        else if (!down) tell(o.tls ? say("net.direct-not-answering") : say("net.not-answering"));
        down = true;
        return;
      }
      down = false;
      for (const at of want) {
        if (cur.has(at)) continue;
        try {
          const server = serve(agent, { hostname: at, ...(o.port !== undefined ? { port: o.port } : {}), allow: o.allow, ...(o.tls ? { tls: o.tls } : {}) });
          cur.set(at, server);
          tell(say("net.answering", { at, port: String(server.port) }));
        } catch (e) {
          tell(say("net.cant-answer", { at, why: (e as Error).message }));
        }
      }
    },
    get port(): number | undefined {
      return cur.values().next().value?.port;
    },
    stop,
  };
}
