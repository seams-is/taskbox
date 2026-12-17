// The direct network provider (network.ts): this machine's own addresses on the networks it is plugged into, and
// TLS with pinned keys (tls.ts) to an address the person types or that pairing learned. Nothing in it is
// platform-specific: the interfaces as the OS lists them, TLS over TCP, SSHSIG-signed envelopes and pairing codes.
// It finds no one by itself: nearby() lists only what an enhancement found (Bonjour, bonjour.ts), else nobody.
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { isIPv4 } from "node:net";
import { say } from "../copy/copy.ts";
import { realClock } from "./clock.ts";
import type { Health, Look, Machine, Network, NetworkRead } from "./network.ts";

// Nothing new for a job's VM to be kept from: Softnet passes only globally routable IPv4 and the vmnet gateway,
// the box's own addresses (where this listens) are blocked at the VM's start (work/tart.ts boxAddresses), and the
// listener never binds a VM bridge and refuses any address on one (allows).
export const DIRECT_VM_BLOCK: readonly string[] = [];

// Interfaces that aren't a network the person is on: loopback, VPN tunnels (Tailscale's among them), VM and
// container bridges, Apple's peer-to-peer links (AWDL, low-latency WLAN), the iPhone USB link, and a Mac's own
// access point. Linux's names are here too.
const NOT_LAN = /^(lo|utun|tun|tap|wg|ipsec|ppp|gif|stf|awdl|llw|anpi|ap\d|bridge|vmenet|vmnet|docker|br-|virbr|veth|tailscale|zt)/;
// Of those, the ones VMs and containers sit behind: no request from them is answered.
const VM_BRIDGE = /^(bridge|vmenet|vmnet|docker|br-|virbr|veth)/;

type Interfaces = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

const octets = (ip: string): number[] => ip.split(".").map(Number);
const toInt = (ip: string): number => octets(ip).reduce((n, o) => n * 256 + o, 0);
const within = (ip: string, net: { address: string; netmask: string }): boolean => {
  const m = toInt(net.netmask);
  return (toInt(ip) & m) >>> 0 === (toInt(net.address) & m) >>> 0;
};

// An IPv4 address a machine can be at: written plainly, unicast, and not loopback, "this network" (0/8), or
// Tailscale's 100.64/10 (that one is Tailscale's, never direct).
export function isDirectAddress(ip: unknown): ip is string {
  if (typeof ip !== "string" || !isIPv4(ip) || ip.split(".").some((o) => o.length > 1 && o.startsWith("0"))) return false;
  const [a, b] = octets(ip) as [number, number];
  return a !== 0 && a !== 127 && a < 224 && !(a === 100 && b >= 64 && b <= 127);
}

// This machine's addresses on its networks, and the VM bridges' subnets, as the OS lists them now.
// lans: the subnets those addresses are on, the only ones answered; names: their interfaces (Bonjour advertises there).
type Net = { address: string; netmask: string };
export function lanOf(ifs: NodeJS.Dict<NetworkInterfaceInfo[]>): { addresses: string[]; lans: Net[]; bridges: Net[]; names: string[] } {
  const addresses: string[] = [];
  const lans: Net[] = [];
  const bridges: Net[] = [];
  const names: string[] = [];
  for (const [name, list] of Object.entries(ifs))
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (VM_BRIDGE.test(name)) bridges.push({ address: a.address, netmask: a.netmask });
      // Not link-local (169.254/16): a self-assigned address, as a Thunderbolt or USB link takes, isn't a network.
      else if (!NOT_LAN.test(name) && isDirectAddress(a.address) && !a.address.startsWith("169.254.") && !addresses.includes(a.address)) {
        addresses.push(a.address), lans.push({ address: a.address, netmask: a.netmask });
        if (!names.includes(name)) names.push(name);
      }
    }
  return { addresses, lans, bridges, names };
}

// Whom the listener answers: another machine on a network this one is directly on, read now. Never this Mac
// itself (a job or app here reaching its own address), never a VM bridge, never a routed or public source.
export function answersIn(lan: ReturnType<typeof lanOf>, ip: string): boolean {
  return isDirectAddress(ip) && !lan.addresses.includes(ip) && !lan.bridges.some((b) => within(ip, b)) && lan.lans.some((n) => within(ip, n));
}

export interface DirectDeps {
  interfaces?: Interfaces;
  now?: () => number; // for the per-turn read the listener answers by (tests: a fake clock)
  // Machines an enhancement found (Bonjour, bonjour.ts): those at an address keep takes are listed by nearby().
  found?: (keep: (ip: string) => boolean) => Machine[];
}
// The interfaces the listener answers by are read at most once a turn, however many requests come.
export const ANSWERS_EVERY_MS = 5_000;

// interfaces: the LAN interfaces this machine is on, as last read (Bonjour advertises on those only).
export function directNetwork(d: DirectDeps = {}): Network & { interfaces(): string[] } {
  const ifs = d.interfaces ?? networkInterfaces;
  let last: ReturnType<typeof lanOf> | undefined;
  let reads = 0;
  const read = () => (reads++, (last = lanOf(ifs())));
  const now = d.now ?? realClock.now;
  let answering: { at: number; lan: ReturnType<typeof lanOf> } | undefined;
  // Found ones only on a network this machine is directly on, as the interfaces are now: never a VM bridge.
  const nearby = (): NetworkRead => {
    const lan = read();
    const machines = d.found?.((ip) => answersIn(lan, ip)) ?? [];
    return { ok: true, state: { running: true, state: say("direct.state"), machines, local: true, ...(lan.addresses[0] ? { self: lan.addresses[0] } : {}) } };
  };
  return {
    provider: "direct",
    encrypts: true,
    tls: true,
    vmBlock: DIRECT_VM_BLOCK,
    // Dialled: any direct address but one behind a VM bridge, as the interfaces were at the last read.
    allows: (ip) => isDirectAddress(ip) && !(last ?? read()).bridges.some((b) => within(ip, b)),
    // Answered: only the networks this machine is directly on, as read within the last turn.
    answers: (ip) => {
      const t = now();
      if (!answering || t - answering.at >= ANSWERS_EVERY_MS) answering = { at: t, lan: lanOf(ifs()) };
      return answersIn(answering.lan, ip);
    },
    // Read each time the listener follows it (each turn): the OS's own list, in process.
    listen: () => read().addresses,
    reads: () => reads,
    interfaces: () => (last ?? read()).names,
    // Always up: there is no service to sign in to. With no address of its own it isn't linked, so once nothing
    // answers for a while this machine says it is offline (observed.ts cutOff), never Tailscale's sign-in.
    async look(): Promise<Look> {
      return { up: true, ...(read().addresses.length ? {} : { linked: false as const }), online: {} };
    },
    nearby: async () => nearby(),
    async health(): Promise<Health> {
      return read().addresses.length ? "up" : "not-up";
    },
    setup: async () => say("direct.setup"),
  };
}
