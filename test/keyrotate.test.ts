// key rotate runner, source and tailscale: each rotation's phases and cancel points against fakes,
// the old key in use until the new one is proved, the code bound to the op, the Tailscale link never
// in an event, a log or a file, and a changed tailnet logging the box out.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cancelConnect } from "../src/connectflow.ts";
import { begin, cancel, pastNoReturn, toPhase } from "../src/core/ops.ts";
import { listKeys } from "../src/keys.ts";
import { KEY_CODE_HANDLER, keyCodeProblem, readRetired, rotateApp, type RotateDeps, stateHash, takeKeyCode } from "../src/keyrotate.ts";
import { rotateArgsProblem } from "../src/keyops.ts";
import { opType } from "../src/optypes/index.ts";
import { ROTATE } from "../src/optypes/keys.ts";
import { openSealed, seal, sealPair } from "../src/tsrotate.ts";
import { boxJson, keptBox, PEMS } from "./fakegithub.ts";

const me = process.getuid!();

function rotating(b: ReturnType<typeof keptBox>) {
  const phases: string[] = [];
  const events: string[] = [];
  const retiredFile = join(b.keysDir, "..", "retired.json");
  const d: RotateDeps = { ...b.d, op: "op_01JD8Q4ZZZZZZZZZZZZZZZZZZZ", retiredFile, phase: (p, t) => phases.push(t ? `${p} ${t}` : p), event: (t) => events.push(t) };
  return { d, phases, events, retiredFile };
}

describe("key rotate runner and source, against a fake GitHub", () => {
  test("a new App by manifest, installed and proved, then switched to; the old one uninstalled and its key gone", async () => {
    const b = keptBox();
    b.gh.willMake("code-cccc", "runner", PEMS[2]!);
    b.codes.push("code-cccc");
    b.gh.installOnPoll();
    const r = rotating(b);
    // The old key is the one in use until the switch.
    let keysAtProve: string[] = [];
    r.d.phase = (p, t) => {
      r.phases.push(t ? `${p} ${t}` : p);
      if (p === "proving") keysAtProve = listKeys(b.keysDir).map((k) => k.name).sort();
    };
    expect(await rotateApp(r.d, "runner")).toBe(0);
    expect([...new Set(r.phases.map((p) => p.split(" ")[0]))]).toEqual(["making", "installing", "proving", "switching", "retiring"]);
    expect(keysAtProve).toEqual(["runner-7000.pem", "runner-7002.pending.pem", "source-7001.pem"]);
    expect(listKeys(b.keysDir).map((k) => k.name).sort()).toEqual(["runner-7002.pem", "source-7001.pem"]);
    expect(boxJson(b).runnerApp).toEqual({ appId: 7002, app: "example-org-taskbox-1-runners-cccc" });
    expect(b.gh.apps.get(7000)!.installs).toEqual([]);
    expect(readRetired(r.retiredFile, me).map((x) => [x.role, x.appId, x.slug])).toEqual([["runner", 7000, "r"]]);
    expect(r.events).toEqual(["connect.made", "key.proved", "key.switched", "key.retired"]);
    for (const s of ["PRIVATE KEY", "code-cccc", "cs-secret-value"]) expect(b.said.join("\n")).not.toContain(s);
  });

  test("op cancel before switching drops the new App, and the old one is kept", async () => {
    const b = keptBox();
    b.gh.willMake("code-cccc", "runner", PEMS[2]!);
    b.codes.push("code-cccc");
    const r = rotating(b);
    await rotateApp(r.d, "runner");
    b.gh.install(7002, ["example-org/taskbox"]);
    const lines = await cancelConnect(b.d, r.d.op);
    expect(lines.length).toBeGreaterThan(0);
    expect(listKeys(b.keysDir).map((k) => k.name).sort()).toEqual(["runner-7000.pem", "source-7001.pem"]);
    expect(b.gh.apps.get(7002)!.installs).toEqual([]);
  });

});

describe("the op types: phases and cancel points", () => {
  const at = (type: string, phase: string) => toPhase(begin([], opType(type), { subject: "box", params: {}, actor: "owner" }, 1).op as never, phase);
  test("runner and source cancel before switching, tailscale before reconnecting, approver before pinning", () => {
    for (const [type, before, from] of [[ROTATE.runner, "proving", "switching"], [ROTATE.source, "installing", "retiring"], [ROTATE.tailscale, "authorising", "reconnecting"], [ROTATE.approver, "waiting", "pinning"]] as const) {
      expect(pastNoReturn(at(type, before))).toBe(false);
      expect(cancel(at(type, before), 2, "owner").ok).toBe(true);
      expect(cancel(at(type, from), 2, "owner")).toMatchObject({ ok: false });
    }
  });
  test("an App rotation never runs beside an update; two rotations of one key attach", () => {
    const run = begin([], opType(ROTATE.runner), { subject: "box", params: {}, actor: "owner" }, 1).op;
    expect(begin([run], opType("remove"), { subject: "box", params: {}, actor: "owner" }, 2).kind).toBe("busy");
    expect(begin([run], opType(ROTATE.runner), { subject: "box", params: {}, actor: "owner" }, 2).kind).toBe("attach");
  });
  test("a signed key rotate carries exactly the value its key needs", () => {
    expect(rotateArgsProblem({ words: ["runner"], state: "a".repeat(64) })).toBeUndefined();
    expect(rotateArgsProblem({ words: ["runner"] })).toMatch(/--state/);
    expect(rotateArgsProblem({ words: ["tailscale"], seal: sealPair().pub, timeout: "10m" })).toBeUndefined();
    expect(rotateArgsProblem({ words: ["tailscale"], seal: sealPair().pub, new: "x" })).toMatch(/takes no --new/);
    expect(rotateArgsProblem({ words: ["release"] })).toMatch(/one of/);
  });
});

describe("the controller's code for a new App", () => {
  const op = (o: Record<string, unknown> = {}) => ({ id: "op_01JD8Q4ZZZZZZZZZZZZZZZZZZZ", type: ROTATE.runner, state: "running", phase: "making", params: { from: "controller", stateHash: stateHash("s".repeat(64)) }, ...o }) as never;
  test("taken only with the state whose hash the op holds, while it makes its App, once", () => {
    const req = { op: "op_01JD8Q4ZZZZZZZZZZZZZZZZZZZ", state: "s".repeat(64), code: "abc" };
    expect(keyCodeProblem(req)).toMatch(/state/); // the state is 64 hex
    const good = { ...req, state: "a".repeat(64) };
    const o = op({ params: { from: "controller", stateHash: stateHash(good.state) } });
    expect("inbox" in takeKeyCode([o], undefined, good)).toBe(true);
    expect(takeKeyCode([o], undefined, { ...good, state: "b".repeat(64) })).toEqual({ why: "that code doesn't carry this rotation's state" });
    expect(takeKeyCode([op({ phase: "installing", params: { from: "controller", stateHash: stateHash(good.state) } })], undefined, good)).toMatchObject({ why: expect.stringMatching(/isn't making/) });
    expect(takeKeyCode([o], { v: 1, op: good.op, code: "x" }, good)).toMatchObject({ why: expect.stringMatching(/took its code already/) });
    expect(takeKeyCode([op({ params: { from: "box" } })], undefined, good)).toMatchObject({ why: expect.stringMatching(/at the box/) });
    expect(KEY_CODE_HANDLER.kind).toBe("key-code");
  });
});

describe("the sealed link", () => {
  test("the seal is the controller's alone", () => {
    const k = sealPair();
    const s = seal(k.pub, "op_x", "https://login.tailscale.com/a/abcdef");
    expect(openSealed(k.priv, "op_x", s)).toBe("https://login.tailscale.com/a/abcdef");
    const bad = Buffer.from(s, "base64url");
    bad[bad.length - 1]! ^= 1;
    expect(openSealed(k.priv, "op_x", bad.toString("base64url"))).toBeUndefined();
  });
});
