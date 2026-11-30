import type { OpDecl } from "./decl.ts";

export const optypes: OpDecl[] = [
  {
    type: "selftest-run",
    phases: ["waiting", "proving"],
    onBoot: () => "fail",
    who: ["service"],
    byLoop: true,
    wayBack: "taskbox selftest run starts it again.",
  },
];
