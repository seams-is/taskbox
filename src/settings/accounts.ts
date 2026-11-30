// The accounts block, apart from the scheduling settings. The service account holds the App key, so it is never the agent or a person (access.ts).
import { oldKeyProblem, validateAccounts, workspacesProblem } from "../access.ts";
import type { Config } from "./core.ts";

export const TAILNET_TAG_SHAPE = /^tag:taskbox(-[a-z0-9]+)*$/;

export function checkAccounts(c: Config): void {
  const old = oldKeyProblem(c as unknown as Record<string, unknown>);
  if (old) throw new Error(old);
  if (!("accounts" in c)) throw new Error("taskbox.json: accounts names the box's accounts: { \"service\": ..., \"agent\": ..., \"people\": [...] }");
  c.accounts = validateAccounts(c.accounts);
  const ws = workspacesProblem(c);
  if (ws) throw new Error(ws);
  if ("tailnetTag" in c && (typeof c.tailnetTag !== "string" || c.tailnetTag.length > 64 || !TAILNET_TAG_SHAPE.test(c.tailnetTag))) throw new Error("taskbox.json: tailnetTag is tag:taskbox, or tag:taskbox- then lowercase letters and digits, such as tag:taskbox-studio");
}

// First-tier guarded keys (reach and trust): a merged change waits for the signed settings apply, then for confirm at the box.
// and then the box's confirm. tailnetTag is here because it decides which of the tailnet's rules reach the box.
export const REACH_KEYS = ["accounts.service", "accounts.agent", "accounts.ssh", "accounts.people", "accounts.workspaces", "tailnetTag"] as const;
