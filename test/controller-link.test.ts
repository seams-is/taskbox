import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkCommand } from "../src/controller/update.ts";

const home = () => mkdtempSync(join(tmpdir(), "link-home-"));

test("a folder already on the PATH gets the link, and the profile is left alone", () => {
  const h = home();
  const said = linkCommand(h, "/x/taskbox", `/usr/bin:${join(h, ".local", "bin")}`);
  expect(readlinkSync(join(h, ".local", "bin", "taskbox"))).toBe("/x/taskbox");
  expect(said).toEqual([`Linked the taskbox command into ${join(h, ".local", "bin")}.`]);
  expect(existsSync(join(h, ".zprofile"))).toBe(false);
  expect(linkCommand(h, "/x/taskbox", `/usr/bin:${join(h, ".local", "bin")}`)).toEqual([]);
});

test("with no such folder on the PATH, it links into ~/.local/bin and adds that to ~/.zprofile once", () => {
  const h = home();
  writeFileSync(join(h, ".zprofile"), "export A=1");
  expect(linkCommand(h, "/x/taskbox", "/usr/bin:/bin").at(-1)).toContain("Open a new Terminal tab");
  linkCommand(h, "/x/taskbox", "/usr/bin:/bin");
  const lines = readFileSync(join(h, ".zprofile"), "utf8").split("\n").filter((l) => l.includes("added by taskbox"));
  expect(lines).toEqual([`export PATH="${join(h, ".local", "bin")}:$PATH" # added by taskbox`]);
  expect(readFileSync(join(h, ".zprofile"), "utf8").startsWith("export A=1\n")).toBe(true);
});

test("someone else's taskbox in the folder is left alone, and the line says how to run it", () => {
  const h = home();
  mkdirSync(join(h, ".local", "bin"), { recursive: true });
  writeFileSync(join(h, ".local", "bin", "taskbox"), "#!/bin/sh\n");
  const said = linkCommand(h, "/x/taskbox", join(h, ".local", "bin"));
  expect(said[0]).toContain("isn't taskbox's, so it was left alone");
  expect(readFileSync(join(h, ".local", "bin", "taskbox"), "utf8")).toBe("#!/bin/sh\n");
});
