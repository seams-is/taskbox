// workspace-clear: a pool account's last agent's files deleted when the guard hands the account on (workspace/handover.ts) or an admin clears it.
// The home moves into a root-only folder first so nobody reads the files while they go, and from then on it can only finish.
import type { OpDecl } from "./decl.ts";

export const optypes: OpDecl[] = [
  {
    type: "workspace-clear",
    phases: ["moving", "deleting"],
    pointOfNoReturn: "moving",
    cancellable: false,
    onBoot: () => "resume",
    who: ["owner", "admin"],
    wayBack: "It can only finish: the files moved aside are deleted, and the account's home is empty already.",
  },
];
