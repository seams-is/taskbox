// Before Active the guard proves the fence: nobody reaches its listener before and after the pool's try,
// which must be refused unseen, and the pool still reaches the internet. A refusal alone can't be told
// from a closed port, so the control on each side is what proves it. Any other failure keeps it waiting.
import { createSocket } from "node:dgram";
import { connect, createServer } from "node:net";
import { type Clock, realClock } from "../clock.ts";

export const PROBE_TIMEOUT_MS = 3_000;
// A UDP refusal is the ICMP unreachable the runtime reports on a connected socket as ECONNREFUSED.
// Bun 1.4.4 reports it; 1.3.13 reports nothing, so there the proof fails.
export const BLOCKED = 3;
export const failCode = (e: unknown) => ((e as NodeJS.ErrnoException)?.code === "ECONNREFUSED" ? BLOCKED : 1);
// On macOS 27.2 pf's block return out for a user match leaves a TCP connect hanging, with no RST. So a
// timed-out TCP try at the guard's listener is BLOCKED, sound only beside the control.
export const timeoutCode = (kind: string | undefined, connected: boolean) => (kind === "tcp" && !connected ? BLOCKED : 1);
export const INTERNET_V4 = "1.1.1.1";
export const INTERNET_V6 = "2606:4700:4700::1111";
const TOKEN = /^[0-9a-f]{32}$/;

export type Proto = "tcp" | "udp";

export interface Listener {
  port: number;
  got(token: string): boolean;
  close(): void;
}

export interface ProbeDeps {
  listen(host: string, proto: Proto): Promise<Listener>;
  // taskbox's own bun and this file, env -i HOME=/var/empty, from /: never the pool account's curl or settings.
  runAs(user: "nobody" | string, args: string[]): Promise<number>;
  token(): string;
}

export type Proof = { ok: true } | { ok: false; why: string };

export async function proveFence(d: ProbeDeps, o: { user: string; lan: { v4?: string; v6?: string; ts?: string; v6global?: boolean } }): Promise<Proof> {
  if (!o.lan.v4) return { ok: false, why: "the box has no LAN address to prove the fence on" };
  const noIcmp = { ok: false as const, why: "taskbox's bun doesn't report a refused UDP try, so the fence can't be proved over UDP" };
  let check: Listener;
  try {
    check = await d.listen("127.0.0.1", "udp");
  } catch (e) {
    return { ok: false, why: `the guard couldn't listen on 127.0.0.1 for UDP: ${String((e as Error).message ?? e).slice(0, 80)}` };
  }
  const port = check.port;
  check.close();
  if ((await d.runAs("nobody", ["udp", "127.0.0.1", String(port), d.token()])) !== BLOCKED) return noIcmp;
  const hosts: [string, string][] = [["IPv4", o.lan.v4]];
  if (o.lan.v6) hosts.push(["IPv6", o.lan.v6]);
  if (o.lan.ts) hosts.push(["Tailscale", o.lan.ts]);
  for (const [fam, host] of hosts) {
    for (const proto of ["tcp", "udp"] as const) {
      let l: Listener;
      try {
        l = await d.listen(host, proto);
      } catch (e) {
        return { ok: false, why: `the guard couldn't listen on ${host} for ${proto.toUpperCase()}: ${String((e as Error).message ?? e).slice(0, 80)}` };
      }
      try {
        const control = d.token();
        const pool = d.token();
        const c = await d.runAs("nobody", [proto, host, String(l.port), control]);
        if (c !== 0 || !l.got(control)) return { ok: false, why: `the control didn't reach the box's own ${fam} address over ${proto.toUpperCase()} as nobody, so the fence can't be proved` };
        const p = await d.runAs(o.user, [proto, host, String(l.port), pool]);
        if (p === 0 || l.got(pool)) return { ok: false, why: `${o.user} reached the box's own ${fam} address over ${proto.toUpperCase()}, so the fence isn't holding` };
        if (p !== BLOCKED) return { ok: false, why: `${o.user}'s try at the box's own ${fam} address over ${proto.toUpperCase()} wasn't refused (exit ${p}), so the fence isn't proved` };
        const again = d.token();
        const c2 = await d.runAs("nobody", [proto, host, String(l.port), again]);
        if (c2 !== 0 || !l.got(again)) return { ok: false, why: `the control didn't reach the box's own ${fam} address over ${proto.toUpperCase()} again after ${o.user}'s try, so its refusal can't be told from a closed port` };
      } finally {
        l.close();
      }
    }
  }
  const out: [string, string][] = [["IPv4", INTERNET_V4]];
  // A ULA alone has no route out.
  if (o.lan.v6global) out.push(["IPv6", INTERNET_V6]);
  for (const [fam, host] of out) {
    for (const proto of ["tcp", "udp"] as const) {
      const r = await d.runAs(o.user, [proto === "tcp" ? "tcp-open" : "dns", host, proto === "tcp" ? "443" : "53", d.token()]);
      if (r !== 0) return { ok: false, why: `${o.user} couldn't reach the internet over ${fam} ${proto.toUpperCase()}, so its workspace wouldn't work` };
    }
  }
  return { ok: true };
}

export function realListen(host: string, proto: Proto, clock: Clock = realClock): Promise<Listener> {
  if (process.env.TASKBOX_TEST === "1" && !host.startsWith("127.")) throw new Error("a real listener off loopback inside a test");
  const seen = new Set<string>();
  const got = (t: string) => seen.has(t);
  if (proto === "tcp") {
    return new Promise((resolve, reject) => {
      const srv = createServer((s) => {
        let idle = clock.after(PROBE_TIMEOUT_MS, () => s.destroy());
        s.on("close", () => idle());
        let buf = "";
        s.on("data", (b) => {
          idle();
          idle = clock.after(PROBE_TIMEOUT_MS, () => s.destroy());
          buf += b.toString("latin1");
          if (buf.length > 64) return void s.destroy();
          const t = buf.trim();
          if (buf.includes("\n") && TOKEN.test(t)) {
            seen.add(t);
            s.end("ok\n");
          }
        });
        s.on("error", () => undefined);
      });
      srv.on("error", reject);
      srv.listen({ host, port: 0, exclusive: true }, () => {
        const a = srv.address();
        resolve({ port: typeof a === "object" && a ? a.port : 0, got, close: () => srv.close() });
      });
    });
  }
  return new Promise((resolve, reject) => {
    const s = createSocket(host.includes(":") ? "udp6" : "udp4");
    s.on("error", reject);
    s.on("message", (m, from) => {
      const t = m.toString("latin1").trim();
      if (m.length <= 64 && TOKEN.test(t)) {
        seen.add(t);
        s.send("ok\n", from.port, from.address);
      }
    });
    let open = true;
    const close = () => {
      if (open) s.close();
      open = false;
    };
    s.on("close", () => (open = false));
    s.bind({ address: host, port: 0, exclusive: true }, () => resolve({ port: s.address().port, got, close }));
  });
}

export async function probe(args: readonly string[], timeoutMs = PROBE_TIMEOUT_MS, clock: Clock = realClock): Promise<number> {
  const [kind, host, portText, token] = args;
  const port = Number(portText);
  if (!host || !/^[0-9a-f.:]{2,45}$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !token || !TOKEN.test(token)) return 2;
  return new Promise<number>((resolve) => {
    let done = false;
    const end = (code: number, close: () => void) => {
      if (done) return;
      done = true;
      cancel();
      try {
        close();
      } catch {}
      resolve(code);
    };
    let close = () => {};
    let connected = false;
    const cancel = clock.after(timeoutMs, () => end(timeoutCode(kind, connected), close));
    if (kind === "tcp" || kind === "tcp-open") {
      const s = connect({ host, port });
      close = () => s.destroy();
      s.on("error", (e) => end(failCode(e), close));
      s.on("connect", () => {
        connected = true;
        if (kind === "tcp-open") end(0, close);
        else s.write(`${token}\n`);
      });
      let buf = "";
      s.on("data", (b) => {
        buf += b.toString("latin1");
        if (buf.startsWith("ok\n")) end(0, close);
      });
      return;
    }
    if (kind === "udp" || kind === "dns") {
      const s = createSocket(host.includes(":") ? "udp6" : "udp4");
      close = () => s.close();
      s.on("error", (e) => end(failCode(e), close));
      s.on("message", (m) => (kind === "dns" ? end(m.length >= 12 && m[0] === 0x7a && m[1] === 0x7a ? 0 : 1, close) : m.toString("latin1") === "ok\n" && end(0, close)));
      const q = Buffer.concat([Buffer.from([0x7a, 0x7a, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from("\x07example\x03com\x00", "latin1"), Buffer.from([0, 1, 0, 1])]);
      s.connect(port, host, () => s.send(kind === "dns" ? q : Buffer.from(`${token}\n`, "latin1"), (e) => e && end(failCode(e), close)));
      return;
    }
    end(2, close);
  });
}

// A token of "-" is read from stdin, so it isn't in argv for ps to show.
export const probeArgs = (args: readonly string[], stdin: string): string[] => (args[3] === "-" ? [...args.slice(0, 3), stdin.trim()] : [...args]);

if (import.meta.main) {
  void (async () => {
    const args = process.argv.slice(2);
    process.exit(await probe(probeArgs(args, args[3] === "-" ? await Bun.stdin.text() : "")));
  })();
}
