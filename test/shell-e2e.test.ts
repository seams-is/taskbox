// End to end: two Macs, each the real background process (startShell: the agent, the CLI's socket and the peer
// listener) on temp folders, with the real work executors over a fake Tart. They pair through the CLI, one
// places a Linux VM job on the other, it runs, and its result shows on the first; then the box goes quiet and
// the first shows "lost contact". Both Macs share this Mac's loopback in place of the tailnet.
import { expect } from "bun:test";
import { ask } from "../src/shell/socket.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { cli, e2e, macAt, twoMacs, until } from "./e2e-kit.ts";
import { TART } from "./work-fake.ts";

e2e("two Macs pair over the CLI; a VM job placed on the box runs there and its result shows here; then lost contact", async (fm) => {
  const here = await macAt("mac-a", fm, false);
  const box = await macAt("box", fm, true);
  expect(box.logs).toContain(`answering other Macs on 127.0.0.1:${box.port}`);
  expect(await here.cli(["setup", "--offer", "none", "--yes"])).toBe(0);
  expect(await box.cli(["setup", "--offer", "vm", "--yes"])).toBe(0);

  // Pairing: this Mac asks, both show one code, and each side's person types the code the other shows, in the app.
  const boxShows = async () => ((await ask(box.agent.d.paths.socket, { op: "view" })).pairing as { peer: string; code: string }[]).find((p) => p.peer === "mac-a")!.code;
  expect(await here.cli(["pair", `127.0.0.1:${box.port}`])).toBe(0);
  const mine = /Code (\d{3}) (\d{3})/.exec(here.out.join("\n"))!.slice(1).join("");
  expect(await boxShows()).toBe(mine);
  expect(await here.cli(["pair", "confirm", "box", mine])).toBe(1); // the CLI can't: a person does, in the app
  expect((await here.confirm("box", await boxShows())).ok).toBe(true);
  expect((await box.confirm("mac-a", mine)).ok).toBe(true);
  // The box keeps the address mac-a spoke from. On one loopback the two differ by port; real Macs share one.
  box.agent.shell.addresses["mac-a"] = `127.0.0.1:${here.port}`;
  await until(fm, "each Mac to read the other", () => here.agent.view().peers[0]?.reach === "fresh" && box.agent.view().peers[0]?.reach === "fresh");

  // A Linux job placed from here runs on the box in a Tart VM behind Softnet, and its exit comes back.
  expect(await here.cli(["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "e2e-1", "--on", "box", "--", "make", "test"])).toBe(0);
  expect(here.out).toContain("e2e-1 placed on box.");
  expect(here.out.at(-1)).toBe("taskbox: e2e-1 done: exit 0"); // run followed its log over the wire to the end
  await until(fm, "the job to finish on the box", () => box.agent.model.items["e2e-1"]?.state === "done");
  expect(box.agent.model.items["e2e-1"]).toMatchObject({ state: "done", reason: "exit 0", from: "mac-a", vm: "tb-e2e-1" });
  expect(fm.argvs.some((a) => a[0] === TART && a[1] === "run" && a.includes("tb-e2e-1") && a.includes("--net-softnet"))).toBe(true);
  expect(fm.vms.size).toBe(0); // the clone is deleted
  await until(fm, "the result to show here", () => here.logs.some((l) => l.includes("box: e2e-1: exit 0")));
  await until(fm, "this Mac's read of the box", () => here.agent.model.peers.box?.read?.status.items.some((i) => i.id === "e2e-1" && i.state === "done") === true);
  // Its checklist, taskbox's own setup steps first, came back with its log: shown in run, and by job show.
  expect(here.out).toContain("taskbox: step 1: Make the VM");
  const n = here.out.length;
  expect(await here.cli(["job", "show", "e2e-1", "box"])).toBe(0);
  expect(here.out.slice(n, n + 3)).toEqual(["e2e-1 on box: done, linux, from mac-a: exit 0", expect.stringMatching(/^  ✓ Make the VM +\d+ s$/), expect.stringMatching(/^  ✓ Start the VM +\d+ s$/)]);
  expect(here.out.at(-1)).toBe("  The steps are what the job reports. taskbox job logs e2e-1 box prints its log.");
  // Its end is told here once: by the box's tell, never again by the reads that show it ended.
  expect(here.agent.notices.map((n) => n.text).filter((t) => t.startsWith("box: e2e-1"))).toEqual(["box: e2e-1: exit 0"]);

  // A long job runs; then the box stops answering. Here, after 3 min, its job shows lost contact, never Done.
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  expect(await here.cli(["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "e2e-2", "--on", "box", "--detach", "--", "long"])).toBe(0);
  await until(fm, "the long job to run, seen from here", () => here.agent.model.peers.box?.read?.status.items.some((i) => i.id === "e2e-2" && i.state === "running") === true);
  box.stop();
  await until(fm, "lost contact", () => here.agent.view().alarms.some((a) => a.kind === "lost-contact" && a.peer === "box" && a.text.includes("running e2e-2:")), 400);
  expect(here.agent.view().peers[0]?.reach).not.toBe("fresh");
}, 60_000);

e2e("a bucket on a paired Mac: made, kept for less time and removed from this Mac's CLI, each loss of data on its person's one yes", async (fm) => {
  const { here, box } = await twoMacs(fm, "vm,storage");
  expect(box.agent.model.storage.state).toBe("on");
  expect(await cli(fm, here, ["bucket", "mb", "art", "--on", "box", "--history", "7"])).toBe(0);
  const made = box.agent.model.storage.buckets.art!;
  expect(made.owner).toBe("mac-a");
  const seen = (name: string) => () => !!here.agent.model.peers.box?.read?.status.storage?.buckets.some((b) => b.name === name);
  await until(fm, "mac-a to read art on box", seen("art"));
  // Keeping more takes no yes; keeping less takes this Mac's person, asked once, and named for the box.
  expect(await cli(fm, here, ["bucket", "set", "art", "--on", "box", "--history", "14"])).toBe(0);
  expect(here.app.asked).not.toContainEqual(expect.stringMatching(/^bucket-set/));
  expect(await cli(fm, here, ["bucket", "set", "art", "--on", "box", "--history", "2"])).toBe(0);
  expect(box.agent.model.storage.buckets.art!.historyDays).toBe(2);
  expect(here.app.asked.filter((a) => a.startsWith("bucket-set"))).toEqual([`bucket-set art;${made.id};2;none`]);
  expect(await cli(fm, here, ["bucket", "rb", "art", "--on", "box"])).toBe(0);
  expect(here.app.asked.filter((a) => a.startsWith("bucket-remove"))).toEqual(["bucket-remove art"]);
  expect(box.agent.model.storage.buckets.art?.state ?? "none").not.toBe("live");
  // Taken without a yes (any process on this Mac), it is refused.
  expect(await cli(fm, here, ["bucket", "mb", "art2", "--on", "box"])).toBe(0);
  await until(fm, "mac-a to read art2 on box", seen("art2"));
  here.app.stop();
  const r = await ask(here.agent.d.paths.socket, { op: "bucket", do: "remove", name: "art2", on: "box" });
  expect(r).toMatchObject({ ok: false, code: "needs-person" });
  expect(box.agent.model.storage.buckets.art2!.state).toBe("live");
}, 120_000);
