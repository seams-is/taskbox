// TypeScript reads the state the Go engine writes (go/internal/engine/state_test.go writes it): each saved state,
// as Go encoded it, put in a state file and loaded with store.ts's own reader, comes out as the state TypeScript
// wrote for the same model does. Off unless TASKBOX_STATE_BOTH_WAYS names Go's file (CI's go job makes it).
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stored } from "../src/engine/index.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { freshShell, load, save } from "../src/shell/store.ts";
import { tmp } from "./tmpclean.ts";

const file = process.env.TASKBOX_STATE_BOTH_WAYS;

test.skipIf(!file)("TypeScript loads every state the Go engine saved as the one it saved itself", () => {
  const lines = readFileSync(file!, "utf8").split("\n").filter(Boolean);
  expect(lines.length).toBeGreaterThan(100);
  const dir = tmp("both-ways-");
  const shell = JSON.stringify(freshShell());
  const now = 1_900_000_000_000;
  let same = 0;
  let loaded = 0;
  for (const [i, l] of lines.entries()) {
    // The Go bytes go in as they are, not parsed and written again here: the line is {"ts":TS,"go":GO}.
    const { ts } = JSON.parse(l) as { ts: { self: { id: string; name: string; uid: number }; install: { version: string } } };
    const tsText = JSON.stringify(ts);
    const goText = l.slice(`{"ts":${tsText},"go":`.length, -1);
    if (goText === tsText) same++;
    const read = (name: string, model: string) => {
      const path = join(dir, `${i}-${name}`, "state.json");
      mkdirSync(join(dir, `${i}-${name}`));
      writeFileSync(path, `{"v":1,"model":${model},"shell":${shell}}`);
      const r = load(path, ts.self, ts.install.version, now)!;
      return { model: stored(r.model), damaged: r.damaged !== undefined };
    };
    const fromGo = read("go", goText);
    const fromTs = read("ts", JSON.stringify(ts));
    expect(fromGo).toEqual(fromTs);
    if (!fromTs.damaged) loaded++;
  }
  console.log(`state both ways: ${lines.length} saved by Go loaded by TypeScript as its own; ${same} byte for byte the same; ${loaded} pass the loaded-state check`);
});

// The background process's own files, as Go wrote them (go/internal/service/state_test.go): the state file with its
// shell record, and the bound account. Read with TypeScript's own readers and written again with its own writers,
// they are the same bytes. Off unless TASKBOX_SHELL_BOTH_WAYS names Go's file (CI's go job makes it).
const shellFile = process.env.TASKBOX_SHELL_BOTH_WAYS;

test.skipIf(!shellFile)("TypeScript reads the state file and binding Go wrote, and writes them again byte for byte", () => {
  const lines = readFileSync(shellFile!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind: "state" | "binding"; text: string });
  expect(lines.filter((l) => l.kind === "state").length).toBeGreaterThan(2);
  expect(lines.filter((l) => l.kind === "binding").length).toBeGreaterThan(1);
  const dir = tmp("both-ways-shell-");
  for (const [i, { kind, text }] of lines.entries()) {
    const from = join(dir, `${i}-go`, `${kind}.json`);
    const to = join(dir, `${i}-ts`, `${kind}.json`);
    mkdirSync(join(dir, `${i}-go`));
    writeFileSync(from, text);
    if (kind === "state") {
      const { self, install } = (JSON.parse(text) as { model: { self: { id: string; name: string; uid: number }; install: { version: string } } }).model;
      const r = load(from, self, install.version, 1_900_000_100_000)!;
      expect(r.damaged).toBeUndefined();
      save(to, r.model, r.shell);
    } else {
      const a = fileBinding(from, join(dir, "no-machine-binding")).read();
      expect(a).toBeDefined();
      fileBinding(to, join(dir, "no-machine-binding")).write(a!);
    }
    expect(readFileSync(to, "utf8")).toBe(text);
  }
});
