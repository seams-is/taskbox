// The network between Macs: plain HTTP on one port, every body a signed envelope (wire.ts), and only over the
// tailnet. Tailscale's WireGuard encrypts every hop, so job logs, outputs and payloads are never readable on a
// LAN. taskbox listens only on this Mac's tailnet address (never 0.0.0.0), answers only tailnet addresses, and
// sends only to them. There is no taskbox-owned tailscaled: it is the Mac's own Tailscale.
import { BUG } from "./report.ts";
import { lookup } from "node:dns/promises";
import { closeSync, createReadStream, openSync, rmSync, writeSync } from "node:fs";
import { Readable } from "node:stream";
import { isIP } from "node:net";
import type { Clock } from "./clock.ts";
import { isTailscaleAddress } from "./tailnet.ts";
import type { Agent, Transport } from "./agent.ts";
import { BODY_MAX, type Envelope, PEER_PORT } from "./wire.ts";
import { SOURCE_MAX } from "./work/order.ts";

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

// drop: the file goes once it has all been read (a private job's outputs, sent to the Mac that placed it).
const streamOf = (file: string, drop = false) => {
  const s = createReadStream(file);
  if (drop) s.once("end", () => rmSync(file, { force: true }));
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

// Which addresses may talk to taskbox, and be talked to. Tests on loopback pass their own.
export type Allow = (ip: string) => boolean;
export const onTailnet: Allow = isTailscaleAddress;

// "host" or "host:port" to an http base URL at an allowed IPv4 address. A name is looked up first (MagicDNS
// gives the tailnet address) and the address it gave is the one used.
export async function urlOf(address: string, allow: Allow = onTailnet): Promise<string> {
  const m = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(address);
  if (!m) throw new Error(`${address} isn't a Mac's name or tailnet address`);
  const ip = isIP(m[1]!) ? m[1]! : (await lookup(m[1]!, { family: 4 })).address;
  if (!allow(ip)) throw new Error(`${m[1]} is at ${ip}, which isn't on the tailnet: taskbox talks to other Macs only over Tailscale. Set up Tailscale on both Macs, then use the Mac's tailnet name`);
  return `http://${ip}:${m[2] ?? PEER_PORT}`;
}

async function capped(r: Response): Promise<unknown> {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await textOf(r, BODY_MAX);
  if (text === undefined) throw new Error("answer too big");
  return JSON.parse(text);
}

export const httpTransport = (clock: Pick<Clock, "timeout">, allow: Allow = onTailnet): Transport => ({
  post: async (address, e, ms) => capped(await fetch(`${await urlOf(address, allow)}/v1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e), signal: clock.timeout(ms), redirect: "error" })),
  hello: async (address, ms) => capped(await fetch(`${await urlOf(address, allow)}/v1/hello`, { signal: clock.timeout(ms), redirect: "error" })),
  upload: async (address, e, file, ms) =>
    capped(await fetch(`${await urlOf(address, allow)}/v1/upload`, { method: "POST", headers: { [ENVELOPE_HEADER]: toHeader(e) }, body: streamOf(file), signal: clock.timeout(ms), redirect: "error" })),
  download: async (address, e, file, ms) => {
    const r = await fetch(`${await urlOf(address, allow)}/v1/outputs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e), signal: clock.timeout(ms), redirect: "error" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const reply = fromHeader(r.headers.get(ENVELOPE_HEADER));
    if (reply === undefined) return capped(r); // a refusal comes as a plain reply, with no bytes
    if (Number(r.headers.get("content-length") ?? 0) > SOURCE_MAX) throw new Error("the outputs are too big");
    const fd = openSync(file, "w", 0o600);
    try {
      let n = 0;
      if (r.body)
        for await (const b of r.body) {
          if ((n += b.length) > SOURCE_MAX) throw new Error("the outputs are too big");
          writeSync(fd, b);
        }
    } finally {
      closeSync(fd);
    }
    return reply;
  },
});

// Answers other Macs on one address. Reads need pairing, like changes: only /v1/hello answers anyone on the
// tailnet, with no work in it. A request from outside the tailnet (sent to this address over the LAN) is refused.
export function serve(agent: Agent, o: { hostname: string; port?: number; allow?: Allow }) {
  const allow = o.allow ?? onTailnet;
  return Bun.serve({
    port: o.port ?? PEER_PORT,
    hostname: o.hostname,
    // A job's code can be large; every other body is read with BODY_MAX (textOf), and code only after its
    // signed message checks (agent.receiveUpload).
    maxRequestBodySize: SOURCE_MAX + BODY_MAX,
    async fetch(req, server) {
      const from = (server.requestIP(req)?.address ?? "").replace(/^::ffff:/, "");
      if (!allow(from)) return new Response("taskbox answers only over the tailnet", { status: 403 });
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/v1/hello") return Response.json(agent.hello());
      if (req.method === "POST" && path === "/v1/upload") {
        const e = fromHeader(req.headers.get(ENVELOPE_HEADER));
        if (e === undefined || !req.body) return new Response("no signed message", { status: 400 });
        return Response.json(await agent.receiveUpload(e, req.body));
      }
      if (req.method !== "POST" || (path !== "/v1" && path !== "/v1/outputs")) return new Response("not found", { status: 404 });
      let body: unknown;
      try {
        const text = await textOf(req, BODY_MAX);
        if (text === undefined) return new Response("too big", { status: 413 });
        body = JSON.parse(text);
      } catch {
        return new Response("not JSON", { status: 400 });
      }
      if (path === "/v1/outputs") {
        const d = await agent.receiveDownload(body);
        if (!d.file) return Response.json(d.reply);
        return new Response(streamOf(d.file, d.drop), { headers: { [ENVELOPE_HEADER]: toHeader(d.reply), "content-type": "application/x-tar" } });
      }
      return Response.json(await agent.receive(body, from));
    },
  });
}

// Follows this Mac's tailnet address: no listener while Tailscale is down, and a new one when the address
// changes. sync() is called each turn.
export function peerListener(agent: Agent, address: () => string | undefined, o: { port?: number; allow?: Allow; log(line: string): void }) {
  let cur: { at: string; server: ReturnType<typeof serve> } | undefined;
  let said = "";
  const say = (l: string) => {
    if (l !== said) o.log((said = l));
  };
  const stop = () => {
    void cur?.server.stop(true);
    cur = undefined;
  };
  return {
    sync(): void {
      const at = address();
      if (cur && cur.at === at) return;
      stop();
      if (!at) return say("not answering other Macs: Tailscale isn't up on this Mac");
      try {
        cur = { at, server: serve(agent, { hostname: at, ...(o.port !== undefined ? { port: o.port } : {}), ...(o.allow ? { allow: o.allow } : {}) }) };
        say(`answering other Macs on ${at}:${cur.server.port}`);
      } catch (e) {
        say(`can't answer other Macs on ${at}: ${(e as Error).message}. Is another taskbox running? If it lasts, this is ${BUG}`);
      }
    },
    get port(): number | undefined {
      return cur?.server.port;
    },
    stop,
  };
}
