// This Mac's key failing to sign (keys.ts, after its second try) is the failure of the send that asked for it,
// handled there: a background peer read is a failed read, never an error nothing handled; a followed log says
// it once and stops; nothing the other Mac would have said is read into it.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { closeLog } from "../src/shell/work/folder.ts";
import { say } from "../src/copy/copy.ts";
import { cliFor } from "./cli-kit.ts";
import { quietJob } from "./quiet-job.ts";
import { settle, id } from "./shell-kit.ts";

setDefaultTimeout(60_000);

const DIDNT = say("key.didnt-sign", { what: "ssh-keygen exit 0, but the signature didn't check: flags 0, counter 7" });
const unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => void unhandled.push(r);
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
});
afterEach(() => void process.off("unhandledRejection", onUnhandled));

async function failingSigns() {
  const q = await quietJob();
  await settle(); // the read the placement started is done
  const sign = q.a.key.sign.bind(q.a.key);
  const fail = { on: true };
  q.a.key.sign = (t: string) => (fail.on ? Promise.reject(new Error(DIDNT)) : sign(t));
  return { ...q, fail };
}

describe("a sign that fails", () => {
  test("a background peer read is a failed read: no error nothing handled, the pairing and handover untouched", async () => {
    const { a, b, log, signs, fail } = await failingSigns();
    const before = structuredClone(a.agent.model.machines[id("the-box")]);
    const tries = { n: 0 };
    const failing = a.key.sign;
    a.key.sign = (t: string) => (tries.n++, failing(t));
    void a.agent.readPeers(); // as the 15 s timer does
    await settle();
    expect(tries.n).toBe(1);
    expect(unhandled).toEqual([]);
    expect(signs.b).toBe(0); // nothing reached the box
    expect(a.agent.model.machines[id("the-box")]?.state).toBe("ready");
    expect(a.agent.model.machines[id("the-box")]?.handover).toBe(before?.handover);
    fail.on = false;
    await a.agent.readPeers();
    expect(b.agent.model.items.j?.state).toBe("running");
    closeLog(log);
  });

  test("a sent message is unsent, with the key's words", async () => {
    const { a, log } = await failingSigns();
    expect(await a.agent.send(id("the-box"), "status", {})).toEqual({ ok: false, unsent: true, why: DIDNT });
    closeLog(log);
  });

  test("a followed log says it once, with how to follow it again, and ends", async () => {
    const { a, log } = await failingSigns();
    const cli = cliFor(a.agent);
    expect(await cli.go("job", "logs", "j", "the-box")).toBe(1);
    expect(cli.out.filter((l) => l.includes("didn't sign"))).toEqual([say("cli.follow.again", { why: DIDNT, id: "j", on: "the-box", sub: "logs" })]);
    expect(unhandled).toEqual([]);
    closeLog(log);
  });
});
