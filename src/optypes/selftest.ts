import type { OpDecl } from "./decl.ts";
import { jobs } from "../copy/index.ts";

export const optypes: OpDecl[] = [
  {
    type: "selftest-run",
    phases: ["waiting", "proving"],
    onBoot: () => "fail",
    who: ["service"],
    byLoop: true,
    wayBack: jobs.selftestRunWayBack,
  },
];
