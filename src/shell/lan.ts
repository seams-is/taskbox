// macOS's Local Network permission (Apple TN3179), on the direct path only: Tailscale's tunnel isn't a local
// network, so it never asks there. macOS asks once, the first time taskbox reaches a machine on the local network,
// and that first connection fails at once. So taskbox asks only when the person starts it, from Add a Mac or
// taskbox pair: the macs reply carries one line saying why macOS will ask (line), and the first dial there connects
// a UDP socket to the Mac being added (TN3179: that brings up the alert, with no traffic). A dial refused while the
// person decides waits for their Allow, then is tried once more. A background dial (to a Mac already paired)
// never goes through here, so it never raises the alert.
// What it knows is only what this process saw: a dial that went means allowed. TN3179 gives a BSD socket no way to
// tell a denial from the other Mac refusing, so taskbox never says "denied" from a refusal: it says what is likely.
import { createSocket } from "node:dgram";
import { isIP } from "node:net";
import { say } from "../copy/copy.ts";
import { PEER_PORT } from "./wire.ts";
import type { Clock } from "./clock.ts";

// How long a refused first dial waits for the person's Allow, and how often it looks.
export const ALLOW_WAIT_MS = 60_000;
export const ALLOW_POLL_MS = 1_000;
export const PROBE_MS = 2_000;
// mDNS's IPv4 group (RFC 6762): what resolving a .local name reaches, so the probe for a name that didn't resolve.
export const MDNS_GROUP = "224.0.0.251";
const MDNS_PORT = 5353;

// What a refusal on the direct path looks like: refused at once, or no route (the spike: Bun says ECONNREFUSED).
const BLOCKED = /refused|EPERM|EHOSTUNREACH|ENETUNREACH|no route/i;
export const blocked = (x: unknown): boolean => {
  const e = (x ?? {}) as { code?: unknown; message?: unknown };
  return BLOCKED.test(`${String(e.code ?? "")} ${String(e.message ?? "")}`);
};

export type LanState = "unknown" | "allowed";

export interface LanDeps {
  // A UDP socket connected to ip (no datagram): true if macOS let this process connect it.
  probe(ip: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
  // A name to its IPv4 address, or undefined when it doesn't resolve.
  resolve(name: string): Promise<string | undefined>;
  // An address on the direct path (direct.ts allows): only those go through the permission.
  direct(ip: string): boolean;
}

// A name that didn't resolve (getaddrinfo's ENOTFOUND, or Bun's DNS words): a typo, or a Mac asleep or away.
const NOT_FOUND = /ENOTFOUND|EAI_NONAME|EAI_AGAIN|getaddrinfo|DNS/i;
export const notFound = (x: unknown): boolean => {
  const e = (x ?? {}) as { code?: unknown; message?: unknown };
  return NOT_FOUND.test(`${String(e.code ?? "")} ${String(e.message ?? "")}`);
};

const fail = (key: "lan.no-answer" | "lan.not-open" | "lan.no-name" | "lan.stopped", address: string) => Object.assign(new Error(say(key, { address })), { code: "LOCAL_NETWORK" });

export class LocalNetwork {
  private seen: LanState = "unknown";
  constructor(private d: LanDeps) {}

  get state(): LanState {
    return this.seen;
  }

  // The line Add a Mac and taskbox pair show beside the direct path, before macOS's alert can show. None once a
  // dial from this process went.
  line(): string | undefined {
    return this.seen === "allowed" ? undefined : say("lan.why");
  }

  // A dial the person started, to address. On the direct path it goes through the permission: an IP as it is; a
  // name by the address it resolves to; a .local name that doesn't resolve by mDNS's group, as resolving it needs
  // the permission too. Anything else is dialled as it is.
  // cancelled: the person stopped asking (the request's connection closed): the wait for Allow ends there.
  async dialTo<T>(address: string, go: () => Promise<T>, cancelled: () => boolean = () => false): Promise<T> {
    const h = address.replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([^:]+):\d+$/, "$1");
    if (isIP(h)) return this.d.direct(h) ? this.dial(h, address, go, blocked, cancelled) : go();
    const ip = await this.d.resolve(h).catch(() => undefined);
    if (ip) return this.d.direct(ip) ? this.dial(ip, address, go, blocked, cancelled) : go();
    if (!/\.local\.?$/i.test(h)) return go();
    // Unresolved, it may be the permission (resolving .local needs it too) or no such Mac: a name still not found
    // once a probe went is said as that (a typo, or a Mac asleep or away), never as a refusal.
    return this.dial(MDNS_GROUP, address, go, (e) => blocked(e) || notFound(e), cancelled).catch((e: unknown) => {
      throw notFound(e) ? fail("lan.no-name", address) : e;
    });
  }

  // Until a dial from here has gone, the alert is brought up first (a UDP socket connected to target). A dial
  // refused then waits for the person's Allow (a connect that goes) and is tried once more; refused again, the
  // permission is on and the other Mac refused. No Allow within the wait says what to do, and the next dial waits
  // again: nothing is taken as denied for good.
  // waits: what failure of the first dial may be the permission, and so waits for Allow. Once a probe went, only a
  // refusal is said as one (lan.not-open); any other failure is the dial's own.
  async dial<T>(target: string, address: string, go: () => Promise<T>, waits: (e: unknown) => boolean = blocked, cancelled: () => boolean = () => false): Promise<T> {
    if (this.seen === "allowed") return go();
    await this.d.probe(target).catch(() => false);
    try {
      const r = await go();
      this.seen = "allowed";
      return r;
    } catch (e) {
      if (!waits(e)) throw e;
      for (const end = this.d.now() + ALLOW_WAIT_MS; this.d.now() < end; ) {
        await this.d.sleep(ALLOW_POLL_MS);
        if (cancelled()) throw fail("lan.stopped", address);
        if (!(await this.d.probe(target).catch(() => false))) continue;
        try {
          const r = await go();
          this.seen = "allowed";
          return r;
        } catch (e2) {
          if (!blocked(e2)) throw e2;
          throw fail("lan.not-open", address);
        }
      }
      throw fail("lan.no-answer", address);
    }
  }
}

// The real probe: a UDP socket connected to target, closed at once; nothing is sent (TN3179). A multicast group is
// mDNS's port, anything else the Mac's taskbox port.
export function udpProbe(target: string, clock: Pick<Clock, "after">): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createSocket("udp4");
    let done = false;
    const end = (ok: boolean) => {
      if (done) return;
      done = true;
      cancel();
      try {
        s.close();
      } catch {}
      resolve(ok);
    };
    const cancel = clock.after(PROBE_MS, () => end(false));
    s.on("error", () => end(false));
    s.connect(target === MDNS_GROUP ? MDNS_PORT : PEER_PORT, target, () => end(true));
  });
}
