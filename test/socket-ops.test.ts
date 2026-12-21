// The local socket's ops that act on this Mac, end to end through the CLI and the real background process
// (startShell): update, tls reset, vm stop, job cancel and job end. Their answers are checked whole, as the app
// and the CLI read them.
import { expect } from "bun:test";
import { say } from "../src/copy/copy.ts";
import { SHELL_VERSION } from "../src/shell/service.ts";
import { ask, request } from "../src/shell/socket.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { cli, e2e, macAt, until } from "./e2e-kit.ts";

const setUp = async (fm: Parameters<Parameters<typeof e2e>[1]>[0], update?: () => Promise<Record<string, unknown>>) => {
  const box = await macAt("box", fm, true, update);
  expect(await box.cli(["setup", "--offer", "vm,host", "--whole-mac-account", "studio", "--yes"])).toBe(0);
  box.out.length = 0;
  return box;
};

e2e("update: none installed here says so; with Taskbox closed it says to open it; open, Sparkle checks", async (fm) => {
  const bare = await macAt("bare", fm, false);
  expect(await ask(bare.agent.d.paths.socket, { op: "update" })).toEqual({ ok: false, why: say("update.not-installed", { mac: "bare" }), agent: SHELL_VERSION });
  let asked = 0;
  const box = await setUp(fm, async () => (asked++, { ok: true, checking: true }));
  expect(await cli(fm, box, ["update"])).toBe(1);
  expect(box.err.at(-1) ?? box.out.at(-1)).toContain(say("update.app-closed", { mac: "box" }));
  expect(asked).toBe(0);
  // Taskbox's own watch: while one is open, Taskbox is, and checks.
  let watched = 0;
  const watching = request(box.agent.d.paths.socket, { op: "watch", app: true }, () => void watched++).catch(() => {});
  await until(fm, "Taskbox's watch", () => watched > 0 && box.agent.appOpen === 1);
  expect(await ask(box.agent.d.paths.socket, { op: "update" })).toEqual({ ok: true, checking: true, agent: SHELL_VERSION });
  expect(asked).toBe(1);
  box.stop();
  await watching;
});

e2e("tls reset: a TLS key that reads fine is kept, and the answer says so", async (fm) => {
  const box = await setUp(fm);
  expect(await ask(box.agent.d.paths.socket, { op: "new-tls-key" })).toEqual({ ok: false, why: say("tls.key-fine"), agent: SHELL_VERSION });
  expect(await cli(fm, box, ["tls", "reset"])).toBe(1);
});

e2e("vm stop here: a running job's VM is stopped and its job cancelled; another's VM is never touched", async (fm) => {
  const box = await setUp(fm);
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  expect(await cli(fm, box, ["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "vmjob", "--detach", "--", "long"])).toBe(0);
  await until(fm, "the job to run", () => box.agent.model.items.vmjob?.state === "running");
  expect(await cli(fm, box, ["vm", "stop", "someone-elses"])).toBe(1);
  expect(await ask(box.agent.d.paths.socket, { op: "vm-stop", vm: "someone-elses" })).toEqual({ ok: false, why: say("vms.not-ours", { vm: "someone-elses" }), agent: SHELL_VERSION });
  box.out.length = 0;
  expect(await cli(fm, box, ["vm", "stop", "tb-vmjob"])).toBe(0);
  expect(box.out.at(-1)).toBe("box: tb-vmjob runs vmjob: cancelled it, and its VM is deleted as it ends");
  await until(fm, "the job to end", () => box.agent.model.items.vmjob?.state === "cancelled");
  expect(fm.vms.has("tb-vmjob")).toBe(false);
});

e2e("job cancel here: a running job is cancelled; one that isn't there is refused", async (fm) => {
  const box = await setUp(fm);
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  expect(await cli(fm, box, ["run", "--kind", "host", "--id", "held", "--detach", "--", "long"])).toBe(0);
  await until(fm, "the job to run", () => box.agent.model.items.held?.state === "running");
  box.out.length = 0;
  expect(await cli(fm, box, ["job", "cancel", "held"])).toBe(0);
  expect(box.out.join("\n")).toContain(say("cli.job.cancelling", { id: "held" }));
  await until(fm, "the job to be cancelled", () => box.agent.model.items.held?.state === "cancelled");
  expect(await cli(fm, box, ["job", "cancel", "nosuch"])).toBe(1);
});

e2e("job end here: a running job is ended, and it ends", async (fm) => {
  const box = await setUp(fm);
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  expect(await cli(fm, box, ["run", "--kind", "host", "--id", "held", "--detach", "--", "long"])).toBe(0);
  await until(fm, "the job to run", () => box.agent.model.items.held?.state === "running");
  box.out.length = 0;
  expect(await cli(fm, box, ["job", "end", "held"])).toBe(0);
  expect(box.out.join("\n")).toContain(say("cli.job.ending", { id: "held" }));
  await until(fm, "the job to end", () => box.agent.model.items.held?.state !== "running");
  expect(await cli(fm, box, ["job", "end", "nosuch"])).toBe(1);
});
