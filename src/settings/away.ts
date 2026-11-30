// The away settings, each with a default: how the box behaves while it is left alone for days.
// publicAddress names sources taskbox knows, never URLs. restartPlan has no default: it is a
// written choice, made once.
import type { Config } from "./core.ts";

export const PUBLIC_ADDRESS_SOURCES = ["cloudflare-trace", "ipify"] as const;
export type PublicAddressSource = (typeof PUBLIC_ADDRESS_SOURCES)[number];
export const RESTART_PLANS = ["kvm", "filevault-off", "accept"] as const;
export type RestartPlan = (typeof RESTART_PLANS)[number];
// The IP-KVM a kvm restart plan names: its name in the box's tailnet view, and the tag it carries.
export interface KvmSettings {
  tailnetName: string;
  tag: string;
}
export interface AwaySettings {
  githubFailures: number; // runner-chain failures in a row before the box reads Failing
  heartbeatGraceMinutes: number; // how far past its own deadline a beat may be before it reads stale
  proofRetryMinutes: number; // a Linux proof that couldn't run tries again after this
  publicAddress: PublicAddressSource[];
  restartPlan?: RestartPlan;
  kvm?: KvmSettings;
  sourceFailures: number; // the job source's failed reads in a row before status and check say so
}
export const DEFAULT_AWAY: AwaySettings = { githubFailures: 3, heartbeatGraceMinutes: 5, proofRetryMinutes: 15, publicAddress: ["cloudflare-trace", "ipify"], sourceFailures: 3 };
type AwayNumber = "githubFailures" | "sourceFailures" | "heartbeatGraceMinutes" | "proofRetryMinutes";
// Keys of the hourly box check and the hold lease, which taskbox no longer has. A file that still
// holds one loads, and the key is passed over with no warning.
const RETIRED_AWAY = ["watchdogIntervalMinutes", "canaryIntervalMinutes", "waitingAlarmMinutes", "watchdogWaitMinutes", "holdLeaseHours", "holdAlarmHours", "requestAlertMinutes"];
const AWAY_BOUNDS: Record<AwayNumber, [number, number]> = {
  githubFailures: [1, 20],
  sourceFailures: [1, 20],
  heartbeatGraceMinutes: [1, 60],
  proofRetryMinutes: [5, 240],
};
const KVM_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const KVM_TAG = /^tag:[a-z0-9][a-z0-9-]{0,62}$/;

export function awayOf(cfg: Config | undefined): AwaySettings {
  return { ...DEFAULT_AWAY, ...((cfg?.base ?? cfg)?.away ?? {}) };
}

export function checkAway(c: Config, warn: (line: string) => void = () => {}): void {
  if (!("away" in c)) return;
  const a = c.away as Record<string, unknown>;
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("taskbox.json: away is an object");
  for (const [k, v] of Object.entries(a)) {
    if (k === "publicAddress") {
      if (!Array.isArray(v) || v.length < 1 || v.length > 2 || new Set(v).size !== v.length || !v.every((x) => (PUBLIC_ADDRESS_SOURCES as readonly unknown[]).includes(x))) throw new Error(`taskbox.json: away.publicAddress is one or two of ${PUBLIC_ADDRESS_SOURCES.join(", ")}`);
      continue;
    }
    if (k === "restartPlan") {
      if (!(RESTART_PLANS as readonly unknown[]).includes(v)) throw new Error(`taskbox.json: away.restartPlan is one of ${RESTART_PLANS.join(", ")}`);
      continue;
    }
    if (k === "kvm") {
      const o = v as Record<string, unknown> | null;
      const keys = o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).sort().join(",") : "";
      if (keys !== "tag,tailnetName" || typeof o!.tailnetName !== "string" || !KVM_NAME.test(o!.tailnetName) || typeof o!.tag !== "string" || !KVM_TAG.test(o!.tag)) throw new Error('taskbox.json: away.kvm is { "tailnetName": the KVM\'s name in the tailnet, "tag": "tag:..." }');
      continue;
    }
    if (RETIRED_AWAY.includes(k)) {
      delete a[k];
      continue;
    }
    const b = AWAY_BOUNDS[k as AwayNumber];
    if (!b) {
      warn(`taskbox.json: away has no setting ${k.replace(/[^\x20-\x7e]/g, "").slice(0, 30)} that this release reads, so it is passed over`);
      delete a[k];
      continue;
    }
    if (!Number.isInteger(v) || (v as number) < b[0] || (v as number) > b[1]) throw new Error(`taskbox.json: away.${k} is ${b[0]} to ${b[1]}`);
  }
}
