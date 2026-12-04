// The network between Macs: plain HTTP on one port, every body a signed envelope (wire.ts), and only over the
// tailnet. Tailscale's WireGuard encrypts every hop, so job logs, outputs and payloads are never readable on a
// LAN. taskbox listens only on this Mac's tailnet address (never 0.0.0.0), answers only tailnet addresses, and
// sends only to them. There is no taskbox-owned tailscaled: it is the Mac's own Tailscale.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Clock } from "../clock.ts";
import { isTailscaleAddress } from "../controller/tailscale.ts";
import type { Agent, Transport } from "./agent.ts";
import { BODY_MAX, PEER_PORT } from "./wire.ts";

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
  const text = await r.text();
  if (text.length > BODY_MAX) throw new Error("answer too big");
  return JSON.parse(text);
}

export const httpTransport = (clock: Pick<Clock, "timeout">, allow: Allow = onTailnet): Transport => ({
  post: async (address, e, ms) => capped(await fetch(`${await urlOf(address, allow)}/v1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e), signal: clock.timeout(ms), redirect: "error" })),
  hello: async (address, ms) => capped(await fetch(`${await urlOf(address, allow)}/v1/hello`, { signal: clock.timeout(ms), redirect: "error" })),
});

// Answers other Macs on one address. Reads need pairing, like changes: only /v1/hello answers anyone on the
// tailnet, with no work in it. A request from outside the tailnet (sent to this address over the LAN) is refused.
export function serve(agent: Agent, o: { hostname: string; port?: number; allow?: Allow }) {
  const allow = o.allow ?? onTailnet;
  return Bun.serve({
    port: o.port ?? PEER_PORT,
    hostname: o.hostname,
    maxRequestBodySize: BODY_MAX,
    async fetch(req, server) {
      const from = (server.requestIP(req)?.address ?? "").replace(/^::ffff:/, "");
      if (!allow(from)) return new Response("taskbox answers only over the tailnet", { status: 403 });
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/v1/hello") return Response.json(agent.hello());
      if (req.method !== "POST" || path !== "/v1") return new Response("not found", { status: 404 });
      let body: unknown;
      try {
        body = JSON.parse(await req.text());
      } catch {
        return new Response("not JSON", { status: 400 });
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
        say(`can't answer other Macs on ${at}: ${(e as Error).message}. Is another taskbox running? If it lasts, this is a bug to report`);
      }
    },
    get port(): number | undefined {
      return cur?.server.port;
    },
    stop,
  };
}
