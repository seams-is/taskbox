// macOS's Local Network permission (Apple TN3179), on the direct path only: Tailscale's tunnel isn't a local
// network, so it never asks there. macOS asks once, the first time taskbox reaches a machine on the local network,
// and that first connection fails at once. So taskbox asks only when the person starts it, from Add a Mac or
// taskbox pair: the macs reply carries one line saying why macOS will ask (line), and the first dial there sends
// one UDP datagram to the Mac being added (TN3179: a UDP connect brings up the alert). A dial refused while the
// person decides waits for their Allow, then is tried once more. A background dial (to a Mac already paired)
// never goes through here, so it never raises the alert.
import { createSocket } from "node:dgram";
import { say } from "../copy/copy.ts";
import { PEER_PORT } from "./wire.ts";
import type { Clock } from "./clock.ts";

// How long a refused first dial waits for the person's Allow, and how often it looks.
export const ALLOW_WAIT_MS = 60_000;
export const ALLOW_POLL_MS = 1_000;
export const PROBE_MS = 2_000;

// What a refusal under the permission looks like: refused at once, or no route (TN3179; Bun says ECONNREFUSED).
const BLOCKED = /refused|EPERM|EHOSTUNREACH|ENETUNREACH|no route/i;
export const blocked = (x: unknown): boolean => {
  const e = (x ?? {}) as { code?: unknown; message?: unknown };
  return BLOCKED.test(`${String(e.code ?? "")} ${String(e.message ?? "")}`);
};

export type LanState = "unknown" | "allowed" | "denied";

export interface LanDeps {
  // One UDP datagram to ip: true if it went (so macOS lets this process reach the local network).
  probe(ip: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  // A Mac paired on the direct path already: the permission was given then.
  pairedDirect?(): boolean;
}

export class LocalNetwork {
  private seen: LanState = "unknown";
  constructor(private d: LanDeps) {}

  get state(): LanState {
    return this.seen === "unknown" && this.d.pairedDirect?.() ? "allowed" : this.seen;
  }
  // Bonjour's word (bonjour.ts): it found a Mac (allowed), or was refused (denied).
  said(s: "allowed" | "denied"): void {
    this.seen = s;
  }

  // The line Add a Mac and taskbox pair show beside the direct path, before macOS's alert can show: why it asks,
  // or, once refused, how to turn it on. None once it is allowed.
  line(): string | undefined {
    const s = this.state;
    return s === "allowed" ? undefined : s === "denied" ? say("lan.denied") : say("lan.why");
  }

  // A dial the person started, to a Mac at ip on the direct path. Until macOS has allowed it, the alert is brought
  // up first (one datagram to ip); a dial refused then waits for the person's Allow (a datagram that goes) and is
  // tried once more. Refused with no Allow, it says how to turn it on.
  async dial<T>(ip: string, go: () => Promise<T>): Promise<T> {
    if (this.state === "allowed") return go();
    if (this.seen === "unknown") await this.d.probe(ip).catch(() => false);
    try {
      const r = await go();
      this.seen = "allowed";
      return r;
    } catch (e) {
      if (!blocked(e)) throw e;
      if (this.seen !== "denied")
        for (let t = 0; t < ALLOW_WAIT_MS; t += ALLOW_POLL_MS) {
          await this.d.sleep(ALLOW_POLL_MS);
          if (!(await this.d.probe(ip).catch(() => false))) continue;
          const r = await go();
          this.seen = "allowed";
          return r;
        }
      this.seen = "denied";
      throw Object.assign(new Error(say("lan.denied")), { code: "LOCAL_NETWORK" });
    }
  }
}

// The real probe: a UDP socket connected to the Mac's taskbox port and one empty datagram, closed at once. Nothing
// listens for UDP there; the send only shows whether macOS lets this process reach that address.
export function udpProbe(ip: string, clock: Pick<Clock, "after">, port = PEER_PORT): Promise<boolean> {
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
    s.connect(port, ip, () => s.send(new Uint8Array(0), (e) => end(!e)));
  });
}
