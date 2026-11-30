// Ctrl-C on the controller: the bare screen exits 0; a watching command stops watching only.
import { describe, expect, test } from "bun:test";
import { interrupted } from "../src/controller/main.ts";

describe("Ctrl-C on the controller", () => {
  test("the bare screen quits with 0 and says nothing", () => {
    expect(interrupted([])).toEqual({ line: "", exit: 0 });
  });
  test("a command that follows an op or a watched read exits 130 and names how to watch again; --detach and plain reads keep Node's own", () => {
    for (const argv of [["drain", "--box", "box-1"], ["stop"], ["update"], ["key", "rotate", "runner"], ["status", "-w"], ["logs", "-f"]]) expect(interrupted(argv)).toMatchObject({ exit: 130, line: expect.stringContaining("watches again") });
    expect(interrupted(["update"])!.line).toContain("taskbox op cancel");
    expect(interrupted(["drain", "--detach"])).toBeUndefined();
    expect(interrupted(["status"])).toBeUndefined();
  });
});
