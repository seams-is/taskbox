// Workspace steps through the real agent spool and dispatcher (core/dispatch.ts), with the real
// ssh-keygen: the agent's unsigned steps and their claim-key proofs, the owner's signed steps and
// the box-side approval check (replay, another workspace's nonce, a stranger's key, args other than
// signed, a size bigger than asked, expiry), the flows' signed steps, and the owner's own Whole.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { parse } from "../src/command.ts";
import type { Config } from "../src/config.ts";
import { nonceOf } from "../src/core/asker.ts";
import { handlersProblem } from "../src/core/dispatch.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { readPending } from "../src/core/pending.ts";
import { argsOf, statementFor, statementText, type Args } from "../src/core/statement.ts";
import { handlersFor } from "../src/handlers/workspace.ts";
import { registry } from "../src/registry.ts";
import { makeClaim, proofWord, signProof, signRequest } from "../src/workspace/claim.ts";
import { freeze, REACH_MS, reachWhy } from "../src/workspace/flows.ts";
import { find } from "../src/workspace/model.ts";
import { keyPair } from "./sshsig.ts";
import { HOUR, INSTALL_ID, N, spoolBox, T, WSCFG } from "./ws-helpers.ts";

const me = process.getuid!();

describe("the handlers", () => {
  test("fit the dispatcher's registry", () => {
    const h = handlersFor({ state: "/x", rootUid: 0 });
    expect(handlersProblem(h)).toBeUndefined();
    expect(h.unsigned.map((u) => u.kind)).toEqual(["workspace-request", "workspace-progress", "workspace-end", "workspace-deny", "workspace-connect"]);
    expect(h.signed.map((s) => s.action)).toEqual(["workspace.approve", "workspace.pause", "workspace.resume", "workspace.end", "workspace.request", "workspace.clear"]);
  });
  test("each command line signs the args, and names the subject, that its handler checks", () => {
    const h = handlersFor({ state: "/x", rootUid: 0 });
    for (const [line, subject] of [["workspace pause nova-1 --to light", "nova-1"], ["workspace pause nova-1 --now -y", "nova-1"], ["workspace clear nova -y", "box"], ["workspace approve nova-1 --size light --screen", "nova-1"]] as const) {
      const p = parse(registry(), line.split(" "));
      if (!p.ok) throw new Error(`${line}: ${p.line}`);
      const args = argsOf(p);
      const handler = h.signed.find((x) => x.action === p.spec.path.join("."))!;
      expect({ line, check: handler.check?.(args), subject: handler.subject(args) }).toEqual({ line, check: undefined, subject });
      const st = (a: Args) => statementText(statementFor({ box: INSTALL_ID, action: handler.action, args: a, subject, nonce: N(1), now: T }));
      expect(st(JSON.parse(JSON.stringify(args)))).toBe(st(args));
    }
  });
});

describe("the agent's unsigned steps", () => {
  test("a request gets an id, holds nothing, and writes its event as the agent's", async () => {
    const b = await spoolBox();
    const o = await b.send("workspace-request", { agent: "nova", size: "heavy", why: "Render the launch video" });
    expect(o.ok).toBe(true);
    expect(find(b.state(), "nova-1")).toMatchObject({ state: "requested", user: null, hold: null, size: "heavy", rq: o.id });
    expect(b.events().map((e) => [e.type, e.subject, e.actor])).toContainEqual(["workspace.requested", "nova-1", "agent nova"]);
  });
  test("a body with a field more, a name that isn't an agent's, or words that aren't plain is refused", async () => {
    const b = await spoolBox();
    for (const body of [{ agent: "nova", size: "light", why: "x", user: "root" }, { agent: "owner", size: "light", why: "x" }, { agent: "nova", size: "light", why: "$(id)" }]) {
      expect(await b.send("workspace-request", body)).toMatchObject({ ok: false, code: "usage" });
    }
  });
  test("with no approver key pinned, or no pool account, a request is refused", async () => {
    expect((await (await spoolBox({ pin: false })).send("workspace-request", { agent: "nova", size: "light", why: "x" })).said).toContain("taskbox key trust approver");
    expect((await (await spoolBox({ pool: false })).send("workspace-request", { agent: "nova", size: "light", why: "x" })).ok).toBe(false);
  });
  test("deny is unsigned, and its event says so; an agent ends only its own request", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "x" });
    await b.send("workspace-request", { agent: "orion", size: "light", why: "x" });
    expect(await b.send("workspace-deny", { name: "nova-1", reason: "after 6pm" })).toMatchObject({ ok: true });
    expect(b.events().find((e) => e.type === "workspace.denied")!.actor).toBe("controller (unsigned)");
    expect((await b.send("workspace-end", { name: "orion-2", agent: "nova", proof: b.claims.proof("end", "orion-2", T, b.claims.keyOf("nova")) })).ok).toBe(false);
    expect(await b.send("workspace-end", { name: "orion-2", agent: "orion" })).toMatchObject({ ok: true });
    expect(find(b.state(), "orion-2")!.state).toBe("withdrawn");
  });
});

describe("claim keys", () => {
  test("a request needs its claim key and a proof by its private half over the box's nonce, once", async () => {
    const b = await spoolBox();
    const k = makeClaim();
    const req = (proof: string) => b.send("workspace-request", { agent: "nova", size: "light", why: "x", claim: k.pub, proof });
    expect(await b.send("workspace-request", { agent: "nova", size: "light", why: "x", proof: "x" })).toMatchObject({ ok: false, code: "usage" });
    // Someone who saw nova's public key, with a proof by their own key; a proof for another size.
    expect(await req(signRequest(makeClaim().pem, "nova", "light", await b.nonce("claims"), T))).toMatchObject({ ok: false, code: "denied" });
    expect(await req(signRequest(k.pem, "nova", "heavy", await b.nonce("claims"), T))).toMatchObject({ ok: false, code: "denied" });
    const n1 = await b.nonce("claims");
    const good = signRequest(k.pem, "nova", "light", n1, T);
    expect(await req(good)).toMatchObject({ ok: true });
    expect(await b.nonce("claims")).not.toBe(n1);
    expect(await req(good)).toMatchObject({ ok: false, code: "stale-state" });
    expect(b.state().workspaces.length).toBe(1);
  });
  test("progress and end need a proof by the bound key, for that step, once each", async () => {
    const b = await spoolBox();
    const k = makeClaim();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Render", claimKey: k });
    expect(find(b.state(), "nova-1")!.claim).toEqual({ key: k.pub, n: 0 });
    const prog = (proof: string | undefined) => b.send("workspace-progress", { name: "nova-1", agent: "nova", text: "x", step: null, saved: false, proof });
    const end = (proof: string) => b.send("workspace-end", { name: "nova-1", agent: "nova", proof });
    expect(await prog(undefined)).toMatchObject({ ok: false, code: "denied" });
    expect(await end(proofWord(signProof(makeClaim().pem, "end", "nova-1", 1, T)))).toMatchObject({ ok: false, code: "denied" });
    // An unused progress proof doesn't stand in for end: the step is in what it signs.
    expect((await end(proofWord(signProof(k.pem, "progress", "nova-1", 4, T)))).ok).toBe(false);
    const good = proofWord(signProof(k.pem, "progress", "nova-1", 5, T));
    expect(await prog(good)).toMatchObject({ ok: true });
    expect(await prog(good)).toMatchObject({ ok: false });
    expect(await end(proofWord(signProof(k.pem, "end", "nova-1", 6, T)))).toMatchObject({ ok: true });
  });
  test("a workspace with no claim key takes no unsigned agent step", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "x" });
    b.put({ ...b.state(), workspaces: b.state().workspaces.map((w) => ({ ...w, claim: null })) });
    expect(await b.send("workspace-end", { name: "nova-1", agent: "nova", proof: undefined })).toMatchObject({ ok: false, code: "denied" });
  });
  test("connect proves the claim key, and only then does the gate's minute open", async () => {
    const b = await spoolBox();
    const k = makeClaim();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Render", claimKey: k });
    await b.signed("workspace.approve", { words: ["nova-1"] });
    b.toReady("nova-1");
    expect(reachWhy(find(b.state(), "nova-1")!, T)).toBeDefined();
    const connect = (pem: string, n: number) => b.send("workspace-connect", { name: "nova-1", agent: "nova", proof: proofWord(signProof(pem, "connect", "nova-1", n, T)) });
    expect(await connect(makeClaim().pem, 1)).toMatchObject({ ok: false, code: "denied" });
    expect(await connect(k.pem, 2)).toMatchObject({ ok: true });
    const w = find(b.state(), "nova-1")!;
    expect(reachWhy(w, T + 30_000)).toBeUndefined();
    expect(reachWhy(w, T + REACH_MS + 1)).toBeDefined();
    expect(reachWhy({ ...w, claim: null }, T + 10 * REACH_MS)).toBeUndefined();
  });
  test("a standing rule an older release left waiting is dropped: every request waits for a signed approval", async () => {
    const b = await spoolBox();
    const pending = rootStateOf(b.p).pending;
    writeFileSync(pending, JSON.stringify({ v: 1, items: [{ id: "pc_01JD8Q4AAAAAAAAAAAAAAAAAAA", kind: "rule", subject: "rules", shows: ["A rule."], actor: "owner", askedAt: T, lapsesAt: T + 86_400_000, payload: {}, digest: "x" }] }), { mode: 0o644 });
    expect(readPending(pending, me)).toEqual({ kind: "ok", value: { v: 1, items: [] } });
    await b.send("workspace-request", { agent: "nova", size: "light", why: "x" });
    expect(find(b.state(), "nova-1")!.state).toBe("requested");
  });
});

describe("the owner's signed steps", () => {
  test("approve at a smaller size gives an account, and the signer is the actor", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "heavy", why: "x" });
    expect(await b.signed("workspace.approve", { size: "light", words: ["nova-1"] })).toMatchObject({ ok: true });
    expect(find(b.state(), "nova-1")).toMatchObject({ state: "approved", size: "light", asked: "heavy", user: "taskbox-ws1" });
    const ev = b.events().find((e) => e.type === "workspace.approved")!;
    expect(ev.actor).toMatch(/^approver \(signed, key SHA256:/);
    expect(find(b.state(), "nova-1")!.by).toBe(ev.actor);
  });
  test("a statement works once, for its own workspace, by the pinned key, over the args sent", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "x" });
    await b.send("workspace-request", { agent: "orion", size: "light", why: "x" });
    const args = { size: "light", words: ["nova-1"] };
    expect(await b.signed("workspace.approve", args, { nonce: await b.nonce("orion-2") })).toMatchObject({ ok: false, code: "stale-state" });
    expect(await b.signed("workspace.approve", args, { key: keyPair() })).toMatchObject({ ok: false, code: "signature" });
    const light = await b.word("workspace.approve", args);
    expect((await b.send("signed", { word: light, action: "workspace.approve", args: { size: "whole", words: ["nova-1"] } })).ok).toBe(false);
    expect(find(b.state(), "nova-1")!.state).toBe("requested");
    const w = await b.word("workspace.approve", args);
    expect(await b.send("signed", { word: w, action: "workspace.approve", args })).toMatchObject({ ok: true });
    expect(await b.send("signed", { word: w, action: "workspace.approve", args })).toMatchObject({ ok: false, code: "stale-state" });
  });
  test("a size bigger than asked, a flag the step doesn't take, two names, and an expired request are refused", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "x" });
    expect(await b.signed("workspace.approve", { size: "whole", words: ["nova-1"] })).toMatchObject({ ok: false, code: "usage" });
    expect(await b.signed("workspace.approve", { size: "light", force: true, words: ["nova-1"] })).toMatchObject({ ok: false, code: "usage" });
    expect((await b.signed("workspace.approve", { size: "light", words: ["nova-1", "orion-2"] })).ok).toBe(false);
    b.sys.clock = T + 25 * HOUR;
    expect(await b.signed("workspace.approve", { size: "light", words: ["nova-1"] })).toMatchObject({ ok: false, code: "expired" });
  });
  test("no nonce is made for a workspace the box doesn't have, or one that is over", async () => {
    const b = await spoolBox();
    expect(await nonceOf(b.d, "nova-9")).toMatchObject({ ok: false, code: "not-found" });
    await b.send("workspace-request", { agent: "nova", size: "light", why: "x" });
    await b.send("workspace-deny", { name: "nova-1", reason: "" });
    expect(await nonceOf(b.d, "nova-1")).toMatchObject({ ok: false, code: "not-found" });
  });
  test("pause --to light and the agent's --downsized, a frozen one's resume, and pause --now", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "heavy", why: "Render" });
    await b.signed("workspace.approve", { words: ["nova-1"] });
    b.toReady("nova-1");
    expect(await b.signed("workspace.pause", { to: "heavy", words: ["nova-1"] })).toMatchObject({ ok: false, code: "usage" });
    expect(await b.signed("workspace.pause", { to: "light", now: true, words: ["nova-1"] })).toMatchObject({ ok: false, code: "usage" });
    expect(await b.signed("workspace.pause", { to: "light", words: ["nova-1"] })).toMatchObject({ ok: true });
    expect(await b.send("workspace-progress", { name: "nova-1", agent: "nova", text: "Light now", step: null, saved: true, downsized: true })).toMatchObject({ ok: true });
    expect(find(b.state(), "nova-1")).toMatchObject({ state: "ready", size: "light", hold: { memoryMB: 8192, cpus: 2 } });
    b.put(freeze(b.state(), { name: "nova-1", text: "memory" }, T).state);
    expect(await b.signed("workspace.resume", { words: ["nova-1"] })).toMatchObject({ ok: true });
    expect(find(b.state(), "nova-1")).toMatchObject({ state: "ready", frozen: null });
    expect(await b.signed("workspace.pause", { now: true, words: ["nova-1"] })).toMatchObject({ ok: true });
    expect(find(b.state(), "nova-1")).toMatchObject({ state: "paused", saved: false, pausedBy: "owner" });
  });
  test("clear asks the guard to clear an idle agent's account, and is refused while it keeps one", async () => {
    const b = await spoolBox();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Render" });
    await b.signed("workspace.approve", { words: ["nova-1"] });
    const clear = (agent: string) => b.signed("workspace.clear", { words: [agent] }, { subject: "box" });
    expect((await clear("nova")).ok).toBe(false);
    await b.signed("workspace.end", { words: ["nova-1"] });
    expect(await clear("nova")).toMatchObject({ ok: true });
    expect(b.state().clearing).toEqual(["nova"]);
    expect((await clear("orion")).ok).toBe(false);
  });
});

describe("the owner's own Whole", () => {
  const PEOPLE: Config = { ...WSCFG, accounts: { ...WSCFG.accounts, people: ["person1"] } };
  test("signed, it approves itself in the box's person account; only a Whole, one at a time", async () => {
    const b = await spoolBox({ cfg: PEOPLE });
    const ask = (args: Args) => b.signed("workspace.request", args, { subject: "box" });
    expect(await ask({ size: "light", why: "Unreal" })).toMatchObject({ ok: false, code: "usage" });
    expect(await ask({ size: "whole", why: "Unreal", user: "someone" })).toMatchObject({ ok: false, code: "usage" });
    expect(await ask({ size: "whole", why: "Unreal" })).toMatchObject({ ok: true });
    expect(find(b.state(), "owner-1")).toMatchObject({ state: "approved", size: "whole", user: "person1", own: true, agent: "owner" });
    expect(b.state().accounts).toEqual({});
    expect(await ask({ size: "whole", why: "Again" })).toMatchObject({ ok: false, code: "busy" });
    // An agent can't ask as the owner, and the owner's own takes no unsigned agent step.
    expect(await b.send("workspace-request", { agent: "owner", size: "whole", why: "x" })).toMatchObject({ ok: false, code: "usage" });
    expect(await b.send("workspace-end", { name: "owner-1", agent: "owner", proof: undefined })).toMatchObject({ ok: false, code: "denied" });
    expect(await b.signed("workspace.end", { words: ["owner-1"] })).toMatchObject({ ok: true });
  });
  test("a box with no person account refuses it", async () => {
    expect(await (await spoolBox()).signed("workspace.request", { size: "whole", why: "Unreal" }, { subject: "box" })).toMatchObject({ ok: false, code: "usage" });
  });
});
