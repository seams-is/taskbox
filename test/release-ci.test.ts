// The PR check's name search.
import { describe, expect, test } from "bun:test";
import { findNames } from "../src/release/names.ts";

describe("the name search", () => {
  // Built here, so this file holds none of what it looks for.
  const at = "@";
  const mail = `pat${at}company.io`;
  const tn = ["box-1", "tail1234", "ts", "net"].join(".");
  const diff = (...lines: string[]) => ["diff --git a/x b/x", "+++ b/src/x.ts", "@@ -1,0 +1,9 @@", ...lines].join("\n");
  test("finds a person's details on an added line only, by file and line", () => {
    const hits = findNames(diff(`+${mail}`, " kept", "+/Users/pat/projects", `+${tn}`, `-removed${at}company.io`));
    expect(hits.map((h) => [h.line, h.what])).toEqual([[1, `an email address: ${mail}`], [4, `a tailnet name: ${tn}`]]);
  });
  test("passes examples, no-reply addresses, documentation addresses and versions", () => {
    expect(findNames(diff("+Co-Authored-By: Claude <noreply@anthropic.com>", "+owner@example.com", "+/Users/<name>/x"))).toEqual([]);
  });
  test("the repo's own words, from its secret", () => {
    expect(findNames(diff("+the private-org/secret-repo repo"), ["private-org/secret-repo", ""])).toHaveLength(1);
  });
});
