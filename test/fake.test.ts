// The fake fails a test whose code runs a command no fake answers, even where the code swallows the error.
import { describe, expect, test } from "bun:test";
import { FakeSys } from "./fake.ts";
import { unknownCommands } from "./helpers.ts";

describe("a command no fake answers", () => {
  test("makes its test fail with the command named, even where the code catches it", async () => {
    const sys = new FakeSys();
    // Code that turns a failed run into undefined, as many callers do: only the record shows it.
    expect(await sys.run("/usr/sbin/sysctl", ["-n", "kern.boottime"]).catch(() => undefined)).toBeUndefined();
    expect(unknownCommands()).toEqual(["/usr/sbin/sysctl -n kern.boottime"]);
    sys.unknown = [];
  });

  const shared = new FakeSys();
  test("a fake shared by a describe is checked after this test", async () => {
    expect((await shared.run("/bin/df", ["-k", "/"])).code).toBe(0);
    expect(unknownCommands()).toEqual([]);
  });
  test("and after the next one too", async () => {
    await shared.run("/usr/bin/true", []).catch(() => undefined);
    expect(unknownCommands()).toEqual(["/usr/bin/true"]);
    shared.unknown = [];
  });
});
