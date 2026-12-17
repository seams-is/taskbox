// The direct network provider (network.ts): this machine's own addresses on the networks it is plugged into, and
// TLS with pinned keys (tls.ts) to an address the person types or that pairing learned. Nothing in it is
// platform-specific: the interfaces as the OS lists them, TLS over TCP, SSHSIG-signed envelopes and pairing codes.
// It finds no one by itself: nearby() lists nobody, and an enhancement (Bonjour, say) can add machines later.
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { isIPv4 } from "node:net";
import { say } from "../copy/copy.ts";
import type { Health, Look, Network, NetworkRead } from "./network.ts";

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
export function lanOf(ifs: NodeJS.Dict<NetworkInterfaceInfo[]>): { addresses: string[]; bridges: { address: string; netmask: string }[] } {
  const addresses: string[] = [];
  const bridges: { address: string; netmask: string }[] = [];
  for (const [name, list] of Object.entries(ifs))
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (VM_BRIDGE.test(name)) bridges.push({ address: a.address, netmask: a.netmask });
      else if (!NOT_LAN.test(name) && isDirectAddress(a.address) && !addresses.includes(a.address)) addresses.push(a.address);
    }
  return { addresses, bridges };
}

export interface DirectDeps {
  interfaces?: Interfaces;
}

export function directNetwork(d: DirectDeps = {}): Network {
  const ifs = d.interfaces ?? networkInterfaces;
  let last: ReturnType<typeof lanOf> | undefined;
  let reads = 0;
  const read = () => (reads++, (last = lanOf(ifs())));
  const nobody = (): NetworkRead => ({ ok: true, state: { running: true, state: say("direct.state"), machines: [], ...(read().addresses[0] ? { self: last!.addresses[0] } : {}) } });
  return {
    provider: "direct",
    encrypts: true,
    tls: true,
    vmBlock: DIRECT_VM_BLOCK,
    // Any direct address but one behind a VM bridge, as the interfaces were at the last read.
    allows: (ip) => isDirectAddress(ip) && !(last ?? read()).bridges.some((b) => within(ip, b)),
    // Read each time the listener follows it (each turn): the OS's own list, in process.
    listen: () => read().addresses,
    reads: () => reads,
    // Always up: there is no service to sign in to. With no address of its own it isn't linked, so once nothing
    // answers for a while this machine says it is offline (observed.ts cutOff), never Tailscale's sign-in.
    async look(): Promise<Look> {
      return { up: true, ...(read().addresses.length ? {} : { linked: false as const }), online: {} };
    },
    nearby: async () => nobody(),
    async health(): Promise<Health> {
      return read().addresses.length ? "up" : "not-up";
    },
    setup: async () => say("direct.setup"),
  };
}
