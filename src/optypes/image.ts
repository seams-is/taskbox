// image-pull: cancelling stops the download; the bytes already fetched are kept, so the next pull goes on from them (byLoop: the loop reads the record as the pull runs).
import type { OpDecl } from "./decl.ts";

export const optypes: OpDecl[] = [
  {
    type: "image-pull",
    phases: ["waiting", "downloading"],
    onBoot: () => "fail",
    who: ["service"],
    byLoop: true,
    wayBack: "taskbox image pull starts it again, from the bytes already fetched.",
  },
];
