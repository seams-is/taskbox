// Every taskbox command in the README's code blocks, run in order against the CLI and a real agent: two
// paired Macs, a git repo, a folder to serve. A README example that is refused, or fails, fails here.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cliFor, JobExecutor, repo } from "./cli-kit.ts";
import { confirm, FakeClock, installed, mac, Net, settle } from "./shell-kit.ts";

export function examples(md: string): string[][] {
  const blocks = md.split("```").filter((_, i) => i % 2 === 1);
  return blocks.flatMap((b) => b.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("taskbox ")).map((l) => l.split(/\s+/).slice(1)));
}

test.serial("every README example works", async () => {
  const md = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  const all = examples(md);
  expect(all.length).toBeGreaterThanOrEqual(7);
  const clock = new FakeClock();
  const net = new Net();
  const here = mac("mac-a", { clock, net, exec: new JobExecutor() });
  const box = mac("mac-b", { clock, net, exec: new JobExecutor() });
  for (const m of [here, box]) await m.agent.start({ loop: false }), installed(m.agent);
  box.agent.peers.openToPairing(); // its person has Add a Mac open
  const code = await repo();
  mkdirSync(join(code, "site"));
  const was = process.cwd();
  process.chdir(code);
  try {
    const c = cliFor(here.agent, { cwd: code, folders: ["./site"], answer: () => box.agent.pairing()[0]!.code });
    for (const argv of all) {
      const n = c.out.length;
      const exit = await c.go(...argv);
      if (argv[0] === "pair") {
        // Each Mac's person types the other's code in Taskbox's menu, with Touch ID or the password.
        const mine = c.out.join("\n").match(/Code (\d{3}) (\d{3})/)?.slice(1).join("") ?? "";
        expect((await confirm(here, "mac-b", box.agent.pairing()[0]!.code)).ok).toBe(true);
        expect((await confirm(box, "mac-a", mine)).ok).toBe(true);
        await settle();
        await here.agent.readPeers();
      }
      expect({ argv: argv.join(" "), exit, said: c.out.slice(n) }).toMatchObject({ exit: 0 });
    }
    expect(readFileSync(join(code, "results", "result.txt"), "utf8")).toMatch(/ran/);
  } finally {
    process.chdir(was);
  }
}, 60_000);
