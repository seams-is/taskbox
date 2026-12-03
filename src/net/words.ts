import type { NetPolicy } from "../vm.ts";
import type { Verdict } from "./rules.ts";
import { jobs } from "../copy/index.ts";

// As loop.ts netFor blocks it by name.
const TAILNET = "100.64.0.0/10";

export function verdictWords(net: Pick<NetPolicy, "block">): (v: Verdict) => string {
  const pubs = new Set(net.block.filter((b) => b.endsWith("/32")));
  return (v) => {
    if (v.allowed) return v.by === "host" || v.rule?.includes("@host") ? jobs.verdictAllowedDnsAtBox : jobs.verdictAllowed;
    if (v.by === "fallback") return v.range ?? jobs.verdictNotRoutable;
    if (v.rule === "@host") return jobs.verdictBoxItself;
    if (v.rule === TAILNET) return jobs.verdictTailnet;
    if (v.rule && pubs.has(v.rule)) return jobs.verdictBoxPublic;
    if (v.rule === "0.0.0.0/0") return jobs.verdictEverything;
    return jobs.verdictRule(v.rule ?? "").trim();
  };
}
