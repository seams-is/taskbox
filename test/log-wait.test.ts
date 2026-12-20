// Following a job's log waits on the agent rather than asking again each second: a read with nothing new is
// held until the log grows, the job moves, or LOG_WAIT_MS passes. Over the wire too, so a follow on a paired Mac
// costs a signed exchange per answer, not per second.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { statSync } from "node:fs";
import { LOG_WAIT_MS } from "../src/engine/index.ts";
import { appendLog, closeLog } from "../src/shell/work/folder.ts";
import { quietJob } from "./quiet-job.ts";
import { settle, id } from "./shell-kit.ts";

setDefaultTimeout(60_000);
const END = Number.MAX_SAFE_INTEGER;

describe("a log read that waits", () => {
  test("answers at once with what is there; with nothing new, when a line is written", async () => {
    const { b, log } = await quietJob();
    const first = await b.agent.logWhen("j", 0, id("mac-a"), false, LOG_WAIT_MS);
    expect(first).toMatchObject({ ok: true, text: expect.stringContaining("running hold"), final: false });
    let got: unknown;
    void b.agent.logWhen("j", (first as { offset: number }).offset, id("mac-a"), false, LOG_WAIT_MS).then((r) => (got = r));
    await settle();
    expect(got).toBeUndefined();
    appendLog(log, "step 2");
    await settle();
    expect(got).toMatchObject({ ok: true, state: "running", final: false });
    closeLog(log);
  });

  test("with nothing new, at most LOG_WAIT_MS later, or as soon as the job moves", async () => {
    const { clock, b } = await quietJob();
    let got: unknown;
    void b.agent.logWhen("j", END, id("mac-a"), false, LOG_WAIT_MS).then((r) => (got = r));
    await clock.advance(LOG_WAIT_MS - 1);
    expect(got).toBeUndefined();
    await clock.advance(1);
    expect(got).toMatchObject({ ok: true, text: "", state: "running" });
    got = undefined;
    void b.agent.logWhen("j", END, id("mac-a"), false, LOG_WAIT_MS).then((r) => (got = r));
    await settle();
    b.exec.ctx!.report({ type: "item-finished", id: "j", result: "exit 0" });
    await settle();
    expect((got as { state: string }).state).not.toBe("running");
  });

  test("a wait over the wire: one signed exchange, answered when the line is written there", async () => {
    const { a, log, signs } = await quietJob();
    let got: unknown;
    void a.agent.remoteLog(id("the-box"), "j", statSync(log.log).size, false, LOG_WAIT_MS).then((r) => (got = r));
    await settle();
    expect(got).toBeUndefined();
    appendLog(log, "step 2");
    await settle();
    expect(got).toMatchObject({ ok: true, state: "running" });
    expect(signs).toEqual({ a: 1, b: 1 });
    closeLog(log);
  });

  // job wait's read: past the end, so no line of the log comes, and a line written doesn't answer it either.
  test("a read past the log's end is answered by the job moving, not by a line", async () => {
    const { b, log } = await quietJob();
    let got: unknown;
    void b.agent.logWhen("j", END, id("mac-a"), false, LOG_WAIT_MS).then((r) => (got = r));
    await settle();
    appendLog(log, "step 2");
    await settle();
    expect(got).toBeUndefined();
    b.exec.ctx!.report({ type: "item-finished", id: "j", result: "exit 0" });
    await settle();
    expect(got).toMatchObject({ ok: true, text: "" });
    expect((got as { state: string }).state).not.toBe("running");
    closeLog(log);
  });

  test("a wait asked for longer than LOG_WAIT_MS is held no longer", async () => {
    const { clock, b } = await quietJob();
    let got: unknown;
    void b.agent.logWhen("j", END, id("mac-a"), false, 10 * LOG_WAIT_MS).then((r) => (got = r));
    await clock.advance(LOG_WAIT_MS);
    expect(got).toMatchObject({ ok: true, text: "" });
  });
});
