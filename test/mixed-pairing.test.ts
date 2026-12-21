// A Bun Mac and a Go Mac, each the whole background process, pair and run a job on each other, both ways round.
// On only with the Go build and TASKBOX_GO_AGENT_MIXED=1 (test/go-agent.ts): the Macs named in
// globalThis.taskboxGoMacs are Go's (go/internal/service), the others Bun's.
import { expect, test } from "bun:test";
import { e2e, macAt, pairUp, until } from "./e2e-kit.ts";
import { id } from "./shell-kit.ts";

const on = process.env.TASKBOX_GO_AGENT !== undefined && process.env.TASKBOX_GO_AGENT_MIXED === "1";
const either = on ? e2e : (name: string) => test.skip(name, () => {});
const g = globalThis as { taskboxGoMacs?: Set<string> };

for (const goMac of ["mac-a", "box"])
  either(`a Bun Mac and a Go Mac (${goMac}) pair, and each runs a job the other placed`, async (fm) => {
    g.taskboxGoMacs = new Set([goMac]);
    const here = await macAt("mac-a", fm, true);
    const box = await macAt("box", fm, true);
    g.taskboxGoMacs = undefined;
    // Which is which: a GoAgent has the Go process's pipes; Bun's Agent doesn't.
    const isGo = (m: typeof here) => "p" in (m.agent as object);
    expect([isGo(here), isGo(box)]).toEqual([goMac === "mac-a", goMac === "box"]);
    for (const m of [here, box]) expect(await m.cli(["setup", "--offer", "vm", "--yes"])).toBe(0);
    await pairUp(fm, here, box);
    for (const [from, to, job] of [[here, box, "there"], [box, here, "back"]] as const) {
      from.out.length = 0;
      expect(await from.cli(["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", job, "--on", to.name, "--", "make", "test"])).toBe(0);
      expect(from.out.at(-1)).toBe(`taskbox: ${job} done: exit 0`);
      await until(fm, `${job} to finish on ${to.name}`, () => to.agent.model.items[job]?.state === "done");
      expect(to.agent.model.items[job]).toMatchObject({ state: "done", reason: "exit 0", from: id(from.name) });
      await until(fm, `${job}'s result on ${from.name}`, () => from.logs.some((l) => l.includes(`${to.name}: ${job}: exit 0`)));
    }
  });
