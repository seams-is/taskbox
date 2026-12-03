// migrate-v3 (migrate/run.ts): begun by the guard after the hop; nobody starts or cancels it, its way back is the old release's rollback watcher. A restart resumes it, every step being idempotent.
import { MIGRATE_PHASES } from "../migrate/run.ts";
import type { OpDecl } from "./decl.ts";
import { update } from "../copy/index.ts";

export const optypes: OpDecl[] = [
  {
    type: "migrate-v3",
    phases: MIGRATE_PHASES,
    cancellable: false,
    onBoot: () => "resume",
    who: ["admin"],
    wayBack: update.wayBackMigrate,
  },
];
