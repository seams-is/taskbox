// Bonjour on the direct path, an enhancement only: while Add a Mac is open (or taskbox pair waits), this Mac
// advertises _taskbox._tcp on its LAN interfaces and lists the Macs that advertise it, so the person picks one
// rather than typing its address. It runs in Taskbox.app's own binary (Taskbox --bonjour, app/Sources/Bonjour.swift:
// Apple's dns_sd to advertise and resolve, Network.framework's NWBrowser to browse), a child of this process that
// writes one JSON line per event and quits when its input closes. Nothing else needs it: with no app, a helper that
// fails, or Local Network denied, Add a Mac lists nobody here and the person types an address, as before.
// What it finds is a hint, never trust: a row is dialled like a typed address, and pairing's codes decide.
import { isDirectAddress } from "./direct.ts";
import type { Machine } from "./network.ts";
import { PEER_PORT } from "./wire.ts";
import { say } from "../copy/copy.ts";
import { ENV } from "./run.ts";

export const BONJOUR_ARG = "--bonjour";
// RFC 6763 §7: _service._proto, the service name at most 15 characters. In app/Info.plist's NSBonjourServices too.
export const BONJOUR_SERVICE = "_taskbox._tcp";
// A helper that ends by itself (it failed, or quit) isn't started again for this long, however often it is wanted.
export const BONJOUR_RETRY_MS = 60_000;
// taskbox pair reads the list again this long after the read that started Bonjour, which finds a Mac within ms.
export const BONJOUR_SETTLE_MS = 3_000;
// The most adverts it holds at once (the helper resolves as many): when full, the oldest goes for the newest, as a
// Mac's own advert starts only when Add a Mac opens there, after any that were already up. At most BONJOUR_MAX
// are listed, and only those whose hello answered with their name (macs.ts).
export const BONJOUR_HELD = 128;
export const BONJOUR_MAX = 32;

// One line from the helper, as it means it: a Mac advertising (its IPv4 addresses, resolved), one gone, Local
// Network denied (kDNSServiceErr_PolicyDenied), or a failure to log.
export type BonjourEvent = { found: string; addresses: string[]; port: number } | { lost: string } | { denied: true } | { failed: string };

// An instance name taskbox advertises: a Mac's LocalHostName, one DNS label of letters, digits and hyphens. Any
// other name is dropped, never rewritten, so a look-alike (another script, an invisible character) can't take or
// remove a real Mac's entry. Names are matched as they are written.
// One that macOS renamed on a conflict ("mac-b (2)", DNSServiceRegister without NoAutoRename) is taken too: its
// hello's name decides which is the real Mac (macs.ts).
export const isInstanceName = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?: \([2-9]\d{0,2}\))?$/.test(v);
// The name an advert is for: without macOS's " (2)".
export const advertBase = (name: string): string => name.replace(/ \(\d+\)$/, "");

// A failure's words from the helper are data: control and format characters out, cut short.
const UNSAFE = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029]+", "gu");
const clean = (v: string): string => v.replace(UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, 300);

export function eventOf(line: string): BonjourEvent | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (o.denied === true) return { denied: true };
  if (typeof o.failed === "string") return { failed: clean(o.failed) };
  if (isInstanceName(o.lost)) return { lost: o.lost };
  if (isInstanceName(o.found) && Array.isArray(o.addresses)) {
    const port = Number.isInteger(o.port) && (o.port as number) > 0 && (o.port as number) < 65536 ? (o.port as number) : PEER_PORT;
    return { found: o.found, addresses: o.addresses.filter(isDirectAddress).slice(0, 8), port };
  }
  return undefined;
}

// A running helper, as the engine holds it: its lines come to onLine; kill ends it; exited says when it ended.
export interface Helper {
  kill(): void;
  exited: Promise<number | null>; // its exit code
}
export type SpawnHelper = (argv: string[], onLine: (line: string) => void) => Helper | undefined;

// What the helper is started with: this Mac's name (the instance it advertises), the port the direct listener is
// on, and the LAN interfaces to advertise on (never a VM bridge: a job's VM doesn't hear it).
export interface Advert {
  name: string;
  port: number;
  interfaces: string[];
}

export interface BonjourDeps {
  app: string; // Taskbox.app; "" when this engine isn't inside one (tests, bun in a checkout): no helper
  spawn: SpawnHelper;
  now(): number;
  log(line: string): void;
}

export class Bonjour {
  private helper: Helper | undefined;
  private running: string | undefined; // the argv it runs with, joined
  private ended = -Infinity; // when a helper last ended by itself
  private found = new Map<string, { addresses: string[]; port: number }>();
  private failedSaid = false; // a failure is logged once a run
  // The helper's own word that macOS refused it Local Network access: a hint for Add a Mac's line only, as the
  // helper's decision may not be this process's.
  denied = false;

  constructor(private d: BonjourDeps) {}

  // Each turn, and when Add a Mac opens or closes: what to advertise now, or undefined to stop. A change starts it
  // afresh.
  want(w: Advert | undefined): void {
    const argv = w && this.d.app && w.interfaces.length ? [`${this.d.app}/Contents/MacOS/Taskbox`, BONJOUR_ARG, w.name, String(w.port), ...w.interfaces] : undefined;
    const key = argv?.join("\0");
    if (key === this.running) return;
    this.stop();
    if (!argv || this.d.now() - this.ended < BONJOUR_RETRY_MS) return;
    const h = this.d.spawn(argv, (l) => this.line(l));
    if (!h) return void (this.ended = this.d.now());
    this.helper = h;
    this.running = key;
    this.failedSaid = false;
    void h.exited.then((code) => {
      if (this.helper !== h) return; // stopped on purpose
      this.helper = this.running = undefined;
      this.found.clear();
      this.ended = this.d.now();
      if (code !== 0) this.d.log(say("bonjour.ended", { code: String(code) }));
    });
  }

  stop(): void {
    const h = this.helper;
    this.helper = this.running = undefined;
    this.found.clear();
    h?.kill();
  }

  get on(): boolean {
    return this.helper !== undefined;
  }

  private line(l: string): void {
    const e = eventOf(l);
    if (!e) return;
    if ("denied" in e) {
      if (!this.denied) this.d.log(say("bonjour.denied"));
      this.denied = true;
    } else if ("failed" in e) {
      if (!this.failedSaid) this.d.log(say("bonjour.failed", { why: e.failed }));
      this.failedSaid = true;
    } else if ("lost" in e) this.found.delete(e.lost);
    else if (!e.addresses.length) this.found.delete(e.found);
    else {
      if (!this.found.has(e.found) && this.found.size >= BONJOUR_HELD) this.found.delete(this.found.keys().next().value!);
      this.found.set(e.found, { addresses: e.addresses, port: e.port });
      this.denied = false;
    }
  }

  // The Macs advertising now, as the direct network lists them: never this Mac (by its name or an address of its
  // own), and only at an address keep(ip) takes: one on a network this Mac is directly on, never a VM bridge.
  // Newest first: the order their hellos go in (macs.ts listMacs).
  machines(self: string, keep: (ip: string) => boolean): Machine[] {
    const out: Machine[] = [];
    for (const [name, f] of [...this.found].reverse()) {
      if (advertBase(name).toLowerCase() === self.toLowerCase()) continue;
      const ip = f.addresses.find(keep);
      if (!ip) continue;
      out.push({ id: `bonjour:${name}`, online: true, address: f.port === PEER_PORT ? ip : `${ip}:${f.port}`, name, os: BONJOUR_OS });
    }
    return out;
  }
}

// Who has Add a Mac open (the app, each taskbox pair), each until its window lapses: Bonjour runs while any is, so
// one closing (taskbox pair ending) stops nobody else's.
export class Openers {
  private until = new Map<string, number>();
  open(opener: string, until: number): void {
    this.until.set(opener, until);
  }
  close(opener: string): void {
    this.until.delete(opener);
  }
  any(now: number): boolean {
    for (const [o, t] of this.until) if (now >= t) this.until.delete(o);
    return this.until.size > 0;
  }
}

// A machine found by Bonjour advertises taskbox itself, whatever OS it is on (macs.ts lists it as a Mac).
export const BONJOUR_OS = "taskbox";

// The real helper: Taskbox.app's binary, with no environment from this process, its input a pipe that closes
// when this process ends (so it never outlives it), its lines read as they come.
export const spawnHelper: SpawnHelper = (argv, onLine) => {
  const start = () => Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...ENV } });
  let p: ReturnType<typeof start>;
  try {
    p = start();
  } catch {
    return undefined;
  }
  void (async () => {
    const dec = new TextDecoder();
    let part = "";
    for await (const b of p.stdout) {
      part += dec.decode(b, { stream: true });
      if (part.length > 64_000) part = ""; // a line that long isn't one of the helper's
      let i: number;
      while ((i = part.indexOf("\n")) >= 0) onLine(part.slice(0, i)), (part = part.slice(i + 1));
    }
  })().catch(() => {});
  return { kill: () => p.kill(), exited: p.exited.then((c) => c, () => null) };
};
