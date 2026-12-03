import type { OpDecl } from "./decl.ts";
import { jobs } from "../copy/index.ts";

export const optypes: OpDecl[] = [
  {
    type: "tool-refresh",
    phases: ["waiting", "verifying", "fetching", "building", "baking", "cleaning"],
    onBoot: () => "fail",
    who: ["service"],
    byLoop: true,
    wayBack: jobs.toolRefreshWayBack,
  },
];
