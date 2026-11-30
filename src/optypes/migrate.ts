// migrate-v3 (migrate/run.ts): begun by the guard after the hop; nobody starts or cancels it, its way back is the old release's rollback watcher. A restart resumes it, every step being idempotent.
import { MIGRATE_PHASES } from "../migrate/run.ts";
import type { OpDecl } from "./decl.ts";

export const optypes: OpDecl[] = [
  {
    type: "migrate-v3",
    phases: MIGRATE_PHASES,
    cancellable: false,
    onBoot: () => "resume",
    who: ["admin"],
    wayBack: "v2.6.1's rollback watcher takes the box back if v3 isn't proved by its deadline.",
  },
];
