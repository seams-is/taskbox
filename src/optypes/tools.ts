import type { OpDecl } from "./decl.ts";

export const optypes: OpDecl[] = [
  {
    type: "tool-refresh",
    phases: ["waiting", "verifying", "fetching", "building", "baking", "cleaning"],
    onBoot: () => "fail",
    who: ["service"],
    byLoop: true,
    wayBack: "taskbox tool refresh starts it again; the pins never change.",
  },
];
