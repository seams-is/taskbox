// The copy table (src/copy/copy.ts): say() fills it in, Copy.swift is generated from it and up to date, its words
// keep the house rules, and refusals carry a code that callers act on instead of the words. Then the copy lint, in
// report mode: user-facing literals still outside the table, listed per file. A directory in ENFORCED fails on any.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { COPY, type Entry, say, slotsOf } from "../src/copy/copy.ts";
import { BUG, CODES } from "../src/engine/index.ts";
import { SWIFT_PATH, swift, swiftName } from "../scripts/copy.ts";
import { open, seal } from "../src/shell/wire.ts";
import { FakeClock, installed, mac, Net, confirm, settle } from "./shell-kit.ts";

const REPO = join(import.meta.dir, "..");
const entries = Object.entries(COPY) as [string, Entry][];

describe("the copy table", () => {
  test("say() fills each slot, and {BUG} with where to report it", () => {
    expect(say("peer.not-paired", { peer: "mac-a", me: "mac-b" })).toBe("mac-a isn't paired with mac-b: pair again");
    expect(say("app.refused-no-reason")).toBe(`taskbox refused, without a reason: ${BUG}`);
    expect(say("wire.too-big")).toBe("too big");
  });

  test("app/Sources/Copy.swift is what scripts/copy.ts makes now: run bun run copy", () => {
    expect(readFileSync(SWIFT_PATH, "utf8")).toBe(swift());
  });

  test("ids are group.words; a bug says {BUG} and only a bug does; slots are plain names", () => {
    for (const [id, e] of entries) {
      expect(id).toMatch(/^[a-z]+(\.[a-z0-9]+(-[a-z0-9]+)*)+$/);
      expect([id, e.kind === "bug"]).toEqual([id, e.text.includes("{BUG}")]);
      for (const s of slotsOf(e.text)) expect(s).toMatch(/^[a-zA-Z]+$/);
      expect(e.text.trim()).toBe(e.text);
    }
    expect(new Set(entries.map(([id]) => swiftName(id))).size).toBe(entries.length);
  });

  // Words the copy doesn't use (slots aside): one name per thing, and Mac for every Mac.
  test("no banned words", () => {
    const banned = /\b(box|laptop|peers?|machines?|agents|organisation)\b|in Terminal|agents fix/i;
    for (const [id, e] of entries) expect([id, banned.test(e.text.replace(/\{[A-Za-z]+\}/g, ""))]).toEqual([id, false]);
  });

  test("every entry is used: by say() in TS, or by Copy in the app", () => {
    const ts = files(join(REPO, "src"), ".ts").filter((f) => !f.includes("/src/copy/")).map((f) => readFileSync(f, "utf8")).join("\n");
    const sw = files(join(REPO, "app", "Sources"), ".swift").filter((f) => !f.endsWith("Copy.swift")).map((f) => readFileSync(f, "utf8")).join("\n");
    const unused = entries.filter(([id, e]) => !ts.includes(`say("${id}"`) && !(e.app && sw.includes(`Copy.${swiftName(id)}`))).map(([id]) => id);
    expect(unused).toEqual([]);
  });
});

describe("codes, not words", () => {
  test("every way open() refuses a message carries a code", async () => {
    const clock = new FakeClock();
    const a = mac("mac-a", { clock, net: new Net() });
    const env = await seal(a.key, { kind: "status", from: "mac-a", to: "mac-b", at: clock.now(), body: {} });
    const code = (raw: unknown, o: { key?: string; now?: number } = {}) => {
      const r = open(raw, "mac-b", o.now ?? clock.now(), () => ("key" in o ? o.key : a.key.key));
      return r.ok ? "ok" : r.code;
    };
    expect(code(env)).toBe("ok");
    expect(code("nonsense")).toBe("not-taskbox");
    expect(code({ m: "x".repeat(300_000), s: env.s })).toBe("too-big");
    expect(code({ ...env, m: "{" })).toBe("not-taskbox");
    expect(code(env, { now: clock.now() + 10 * 60_000 })).toBe("clock");
    expect(code(env, { key: undefined })).toBe("not-paired");
    expect(code({ ...env, m: env.m.replace('"status"', '"about"') })).toBe("untrusted-key");
    expect(open(env, "mac-c", clock.now(), () => a.key.key)).toMatchObject({ ok: false, code: "not-for-here" });
    for (const c of ["not-taskbox", "too-big", "not-for-here", "clock", "not-paired", "untrusted-key"]) expect(CODES).toContain(c as never);
  });

  // mac-b forgot mac-a; mac-a's next read hears so, signed, and lets mac-b go. Only the code decides: reworded, it
  // still counts; from a Mac too old to send codes, its old words still count; anything else doesn't.
  async function forgotten(reword?: (body: Record<string, unknown>) => void) {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("mac-b", { clock, net });
    for (const x of [a, b]) await x.agent.start(), installed(x.agent);
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "mac-b", a.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", b.agent.pairing()[0]!.code);
    await settle();
    expect(a.agent.model.peers["mac-b"]?.pairing).toBe("paired");
    delete b.agent.model.peers["mac-a"];
    if (reword) {
      const receive = b.agent.receive.bind(b.agent);
      b.agent.receive = async (e, from) => {
        const back = JSON.parse(((await receive(e, from)) as { m: string }).m);
        reword(back.body);
        const { v: _, ...m } = back;
        return seal(b.key, m);
      };
    }
    const why = await a.agent.readPeer("mac-b");
    return { why, pairing: a.agent.model.peers["mac-b"]?.pairing };
  }

  test("told it isn't paired: let go, by the code", async () => {
    const r = await forgotten();
    expect(r.why).toMatch(/isn't paired with mac-b/);
    expect(r.pairing).not.toBe("paired");
  });

  test("the words rewritten, the code the same: still let go", async () => {
    const r = await forgotten((b) => void (b.refused = "mac-a and mac-b aren't together any more"));
    expect(r.pairing).not.toBe("paired");
  });

  test("an older Mac without codes: its old words still count; other words don't", async () => {
    expect((await forgotten((b) => void delete b.code)).pairing).not.toBe("paired");
    expect((await forgotten((b) => (delete b.code, (b.refused = "something else")))).pairing).toBe("paired");
  });
});

// The copy lint. Report mode: it lists, it doesn't fail, until a directory joins ENFORCED as its words move.
const ENFORCED: string[] = ["src/copy", "src/shell/main.ts"];
const TS_SINK = /(\bwhy:|\brefused:|\breason:|\bdetail:|\bsaid:|\bfail\(|\bio\.out\(|\bno\()\s*[`"']/;
const SWIFT_SINK = /\b(Text|Button|Label|Toggle)\(\s*"|\.(alert|help|navigationTitle)\(\s*"|\btitle:\s*"/;

function files(dir: string, ext: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p, ext) : p.endsWith(ext) ? [p] : [];
  });
}

function findings(): Map<string, number> {
  const found = new Map<string, number>();
  const scan = (f: string, sink: RegExp) => {
    const n = readFileSync(f, "utf8").split("\n").filter((l) => sink.test(l) && !/^\s*\/\//.test(l)).length;
    if (n) found.set(relative(REPO, f), n);
  };
  for (const f of files(join(REPO, "src"), ".ts")) scan(f, TS_SINK);
  for (const f of files(join(REPO, "app", "Sources"), ".swift")) if (!f.endsWith("Copy.swift")) scan(f, SWIFT_SINK);
  return found;
}

describe("the copy lint", () => {
  test("lists user-facing words still outside the table; fails only in ENFORCED directories", () => {
    const found = findings();
    const total = [...found.values()].reduce((x, y) => x + y, 0);
    console.log(`copy lint (report): ${total} lines in ${found.size} files still say their own words`);
    for (const [f, n] of [...found].sort((x, y) => y[1] - x[1])) console.log(`  ${String(n).padStart(4)}  ${f}`);
    const enforced = [...found.keys()].filter((f) => ENFORCED.some((d) => f === d || f.startsWith(`${d}/`)));
    expect(enforced).toEqual([]);
    expect(total).toBeGreaterThan(0); // the scan sees the code it means to: a broken pattern finds nothing
  });
});
