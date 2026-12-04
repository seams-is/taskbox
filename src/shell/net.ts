// The network between Macs: plain HTTP over the tailnet or the LAN, one port, every body a signed envelope
// (wire.ts). There is no taskbox-owned tailscaled: the Mac's own Tailscale, or the LAN, carries it. Tailscale
// encrypts its hops; on a LAN the bodies travel in the clear, signed but readable (they hold no secrets).
import type { Clock } from "../clock.ts";
import type { Agent, Transport } from "./agent.ts";
import { BODY_MAX, PEER_PORT } from "./wire.ts";

// "host", "host:port", "[v6]:port" or a bare IPv6 address, to a base URL.
export function urlOf(address: string): string {
  if (/^\[.*\](:\d+)?$/.test(address)) return `http://${/:\d+$/.test(address.replace(/^\[.*\]/, "")) ? address : `${address}:${PEER_PORT}`}`;
  if ((address.match(/:/g) ?? []).length > 1) return `http://[${address}]:${PEER_PORT}`;
  return `http://${/:\d+$/.test(address) ? address : `${address}:${PEER_PORT}`}`;
}

async function capped(r: Response): Promise<unknown> {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  if (text.length > BODY_MAX) throw new Error("answer too big");
  return JSON.parse(text);
}

export const httpTransport = (clock: Pick<Clock, "timeout">): Transport => ({
  post: async (address, e, ms) => capped(await fetch(`${urlOf(address)}/v1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e), signal: clock.timeout(ms), redirect: "error" })),
  hello: async (address, ms) => capped(await fetch(`${urlOf(address)}/v1/hello`, { signal: clock.timeout(ms), redirect: "error" })),
});

// Answers other Macs. Reads need pairing, like changes: only /v1/hello answers anyone, with no work in it.
export function serve(agent: Agent, o: { port?: number; hostname?: string } = {}) {
  return Bun.serve({
    port: o.port ?? PEER_PORT,
    hostname: o.hostname ?? "0.0.0.0",
    maxRequestBodySize: BODY_MAX,
    async fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/v1/hello") return Response.json(agent.hello());
      if (req.method !== "POST" || path !== "/v1") return new Response("not found", { status: 404 });
      let body: unknown;
      try {
        body = JSON.parse(await req.text());
      } catch {
        return new Response("not JSON", { status: 400 });
      }
      return Response.json(await agent.receive(body, (server.requestIP(req)?.address ?? "").replace(/^::ffff:/, "")));
    },
  });
}
