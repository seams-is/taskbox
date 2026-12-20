// Two paired Macs, each agent in process with no loop running; mac-a has placed job j on the-box, where it runs
// and has printed nothing. signs counts what each Mac's device key signs. log-wait.test.ts and bench.test.ts use it.
import { expect } from "bun:test";
import { join } from "node:path";
import { folderIn } from "../src/shell/work/folder.ts";
import { cliFor, JobExecutor } from "./cli-kit.ts";
import { confirm, FakeClock, installed, mac, Net, settle } from "./shell-kit.ts";

export async function quietJob() {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net, exec: new JobExecutor() });
  const b = mac("the-box", { clock, net, exec: new JobExecutor() });
  for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
  b.agent.peers.openToPairing(); // its person has Add a Mac open
  const r = await a.agent.pair("the-box");
  if (!r.ok) throw new Error(r.why);
  await confirm(a, "the-box", b.agent.pairing()[0]!.code);
  await confirm(b, "mac-a", r.code);
  await settle();
  await a.agent.readPeers();
  expect(await cliFor(a.agent).go("run", "--kind", "linux", "--on", "the-box", "--id", "j", "--detach", "--", "hold")).toBe(0);
  expect(b.agent.model.items.j?.state).toBe("running");
  const log = folderIn(join(b.dir, "state", "items", "j"));
  const signs = { a: 0, b: 0 };
  for (const [k, m] of [["a", a], ["b", b]] as const) {
    const sign = m.key.sign.bind(m.key);
    m.key.sign = (t: string) => (signs[k]++, sign(t));
  }
  return { clock, a, b, log, signs };
}
