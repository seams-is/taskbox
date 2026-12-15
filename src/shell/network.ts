// The network between machines, as one seam: how this machine is reached and reaches others, whether the wire is
// encrypted, who is nearby, who is online, and what setup needs. Trust is never the network's: every message is
// signed by the sender's device key and checked against the pinned one (wire.ts), whatever carries it. One
// provider today, Tailscale (tailnet.ts); net.ts carries the bytes over whichever network is in use.
import { TAILSCALE_VM_BLOCK } from "./tailnet.ts";

// A machine the network lists, by the provider's own stable id: its name (unique on that network), its OS as the
// network reports it, and when it was last seen.
export interface Machine {
  id: string;
  online: boolean;
  address: string | null; // its IPv4 address on the network: what is dialled
  name: string;
  os: string;
  lastSeen?: number;
  owner?: string; // the account it is signed in as, where the network says
}

export interface NetworkState {
  running: boolean;
  // Up and in touch: false while it runs with no working network under it (Wi-Fi down, a network that wants a
  // browser sign-in). Left out when it is.
  linked?: false;
  state: string; // the provider's own word for its state, to show
  machines: Machine[];
  self?: string; // this machine's own address on the network
  selfId?: string; // and its id
}

// One read of the network. absent: its provider isn't installed on this machine, which is a state to show, not a
// failure; the rest are reads that failed.
export type NetworkRead = { ok: true; state: NetworkState } | { ok: false; why: "absent" | "unreadable" | "timeout" | "not-json"; detail: string };

// What the network says about the address a request came from: its machine name, and the account it's signed in as.
export interface Whois {
  name: string;
  owner?: string;
}

// Each turn's word on liveness, on the provider's own cadence: whether this machine is on the network (a blip
// isn't down), whether it has a working network under it, and each address the network lists, online or not.
export interface Look {
  up: boolean;
  linked?: false;
  online: Record<string, boolean>;
  names?: Record<string, string>; // each name held by one machine, lower-cased, to its address; none when unread
}

// up: on the network; absent: its provider isn't installed here (not an error: setup says what it means);
// not-up: installed but not on the network.
export type Health = "up" | "absent" | "not-up";

export interface Network {
  readonly provider: string;
  // Envelopes are signed, not encrypted (net.ts), so every provider encrypts each hop itself.
  readonly encrypts: true;
  // Reach: the only addresses dialled (net.ts urlOf) and answered (net.ts serve), and where this machine listens:
  // its address at the last look, none while it isn't on the network.
  allows(ip: string): boolean;
  listen(): string | undefined;
  // Liveness: look() each turn; reads() counts the reads it made, so the listener follows each new one.
  look(): Promise<Look>;
  reads(): number;
  // Discovery: the machines on the network, read now (Add a machine, macs.ts).
  nearby(): Promise<NetworkRead>;
  // Who the network says is at an address: undefined if no machine there; throws if it can't say. Optional: a
  // network that can't say leaves a pairing ask's name unchecked.
  whois?(address: string): Promise<Whois | undefined>;
  // Setup and health: read now, and open what the person needs next, saying what to do there.
  health(): Promise<Health>;
  setup(): Promise<string>;
  // Ranges a box (a job's VM) must never reach.
  readonly vmBlock: readonly string[];
}

// What startShell needs of the network: where to listen and whom to answer.
export type Reach = Pick<Network, "allows" | "listen"> & Partial<Pick<Network, "reads">>;

// Every provider's ranges, blocked in every VM whichever network is in use: one installed later is still kept out.
export const VM_BLOCK: readonly string[] = [...TAILSCALE_VM_BLOCK];
