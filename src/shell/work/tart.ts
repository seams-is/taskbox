// Tart, the pinned version taskbox already uses, called by its full path and never bundled. Each method is one
// of Tart 2.41.1's own commands. Networking is Softnet: a VM reaches the internet, never the box or the LAN.
import { dirname } from "node:path";
import { networkInterfaces } from "node:os";
import type { Child, Procs, RunOut, StartOpts } from "./proc.ts";

// Once tailscaled runs the box routes it, and a VM must reach no tailnet address (loop.ts TAILNET_RANGE).
export const TAILNET_RANGE = "100.64.0.0/10";

export interface TartConfig {
  bin: string; // the pinned tart, full path
  home: string; // the box user's home: Tart keeps its VMs and images under ~/.tart
  // The setuid Softnet the pkg places. null runs Tart's own shared network instead: only the opt-in
  // real-Tart test does that, on a Mac without the pkg, and nothing else may.
  softnet: string | null;
  tartHome?: string;
}

// The box's own addresses, so a VM can't reach them by any route (loop.ts netFor).
export function boxAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => `${a!.address}/32`);
}

// Softnet passes only a VM's IPv4 (and ARP): every IPv6 frame is dropped, so a VM has no ULA, link-local or
// tailnet IPv6 to reach. Of IPv4 it passes only globally routable addresses unless a rule says otherwise, so the
// LAN, link-local and 100.64/10 are out of reach already; the rules block them again by name, with the box's
// own addresses and @host (the box both ways: an "out" rule makes Softnet stateful for every flow). DNS to
// @host is blocked too: the box's resolver knows tailnet and VPN names. The guest asks PUBLIC_DNS instead
// (vm.ts GUEST seal), over the internet like any other traffic.
export const PUBLIC_DNS = ["1.1.1.1", "1.0.0.1"];
export function netArgs(c: TartConfig, own = boxAddresses()): string[] {
  if (c.softnet === null) return [];
  return ["--net-softnet", `--net-softnet-block=${[...own, TAILNET_RANGE, "@host"].join(",")}`];
}

export interface TartVm {
  Name: string;
  State?: string;
  Running?: boolean;
  Source?: string;
}

export class Tart {
  readonly env: Record<string, string>;
  constructor(
    private p: Procs,
    readonly c: TartConfig,
  ) {
    // Tart finds Softnet on PATH. Nothing else of the agent's environment reaches it.
    this.env = {
      PATH: [...(c.softnet ? [dirname(c.softnet)] : []), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      HOME: c.home,
      LANG: "en_US.UTF-8",
      // Tart prunes its cache on clone and pull, and could remove an image another VM is about to need.
      TART_NO_AUTO_PRUNE: "1",
      ...(c.tartHome ? { TART_HOME: c.tartHome } : {}),
    };
  }

  private run(args: string[], timeoutMs: number, o: Partial<StartOpts> = {}): Promise<RunOut> {
    return this.p.run({ ...o, argv: [this.c.bin, ...args], env: this.env, timeoutMs });
  }

  async list(): Promise<TartVm[] | undefined> {
    const r = await this.run(["list", "--format", "json"], 30_000);
    if (!r.ok) return undefined;
    try {
      return JSON.parse(r.stdout || "[]") as TartVm[];
    } catch {
      return undefined;
    }
  }

  async get(vm: string): Promise<{ OS?: string; Memory?: number } | undefined> {
    const r = await this.run(["get", vm, "--format", "json"], 30_000);
    if (!r.ok) return undefined;
    try {
      return JSON.parse(r.stdout) as { OS?: string; Memory?: number };
    } catch {
      return undefined;
    }
  }

  // An image's download (pull.ts), however long it takes, and a clone from the image once it is here.
  pulling = (image: string, onLine: (l: string) => void): Child => this.p.start({ argv: [this.c.bin, "pull", image], env: this.env, onLine });
  cloning = (image: string, vm: string, onLine: (l: string) => void): Child => this.p.start({ argv: [this.c.bin, "clone", image, vm], env: this.env, onLine });
  set = (vm: string, memoryMB: number, cpus?: number) => this.run(["set", vm, "--memory", String(memoryMB), ...(cpus ? ["--cpu", String(cpus)] : [])], 30_000);

  // dirs: folders of this Mac shared into the VM (NAME:PATH:ro), read-only: a bucket's ciphertext and rclone.
  boot(vm: string, onLine: (l: string) => void, dirs: string[] = []): Child {
    return this.p.start({ argv: [this.c.bin, "run", vm, "--no-graphics", "--no-audio", "--no-clipboard", ...netArgs(this.c), ...dirs.flatMap((d) => ["--dir", d])], env: this.env, onLine });
  }

  // Every call into the guest is tart exec, through the VM's control socket, never over the network.
  exec(vm: string, argv: string[], o: Pick<StartOpts, "stdin" | "stdout" | "onLine"> = {}): Child {
    return this.p.start({ ...o, argv: [this.c.bin, "exec", ...(o.stdin !== undefined ? ["-i"] : []), vm, ...argv], env: this.env });
  }
  execRun = (vm: string, argv: string[], timeoutMs: number, o: Pick<StartOpts, "stdin" | "stdout"> = {}) =>
    this.run(["exec", ...(o.stdin !== undefined ? ["-i"] : []), vm, ...argv], timeoutMs, o);

  stop = (vm: string) => this.run(["stop", vm, "--timeout", "30"], 90_000);
  delete = (vm: string) => this.run(["delete", vm], 60_000);
}
