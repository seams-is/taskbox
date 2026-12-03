// Kept apart from config.ts's Paths, so packages that add state add it here without editing config.ts.
import { dirname, join } from "node:path";
import { guard } from "../copy/index.ts";

export interface RootState {
  dir: string; // /opt/taskbox-state: root's, 755
  approvers: string; // root's, 644
  nonces: string; // root's, 644
  pending: string; // root's, 644
  control: string; // root's, 644
  polls: string; // root's, 644
  outcomes: (spool: string) => string; // root's folder at 711 per spool, one 644 file per outcome
  ops: string;
  events: string;
  admins: string; // root's, 600
  agentSpool: string; // the agent account's, 700
  serviceSpool: string; // the service account's, 700
  adminSpool: string; // root's, 700: run as root
}

export const rootState = (root: string): RootState => rootStateIn(join(root, "opt/taskbox-state"));
export const rootStateOf = (p: { installId: string }): RootState => rootStateIn(dirname(p.installId));

export function rootStateIn(dir: string): RootState {
  return {
    dir,
    approvers: join(dir, "approvers.json"),
    nonces: join(dir, "nonces.json"),
    pending: join(dir, "pending.json"),
    control: join(dir, "control.json"),
    polls: join(dir, "polls.json"),
    outcomes: (spool: string) => {
      if (!/^(agent|service|admin|pool-[1-9][0-9]?)$/.test(spool)) throw new Error(guard.spoolNameBad);
      return join(dir, "outcomes", spool);
    },
    ops: join(dir, "ops"),
    events: join(dir, "events"),
    admins: join(dir, "admins.jsonl"),
    agentSpool: join(dir, "agent-spool"),
    serviceSpool: join(dir, "service-spool"),
    adminSpool: join(dir, "admin-spool"),
  };
}

export interface LoopState {
  ops: string;
  events: string;
}
export function loopState(serviceState: string): LoopState {
  return { ops: join(serviceState, "ops"), events: join(serviceState, "events") };
}
