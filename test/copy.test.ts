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
const ENFORCED: string[] = ["src/copy", "src/shell/main.ts", "app/Sources"];
const TS_SINK = /(\bwhy:|\brefused:|\breason:|\bdetail:|\bsaid:|\bfail\(|\bio\.out\(|\bno\()\s*[`"']/;
// Swift: where the app shows or says a string, and a literal there with words of its own (Copy.swift aside).
// Interpolations don't count, so "\(mac): \(text)" is layout, not words. A branch after ? or ?? counts once it
// has a space: "is.seams.taskbox" and "approve" are ids, not words (so a one-word branch isn't caught).
const SWIFT_SINK =
  /\b(?:Text|Button|Label|Toggle|Picker|TextField|Stepper|DisclosureGroup|Window|WindowGroup|Menu|Link)\(\s*(?=")|\.(?:alert|help|navigationTitle|confirmationDialog)\(\s*(?=")|\b(?:messageText|informativeText|title|note|status|why|problem)\s*=\s*(?=")|\b(?:title|why|reason|text|body|prompt):\s*(?=")|\baddButton\(withTitle:\s*(?=")/g;
const SWIFT_BRANCH = /\?\s*(?=")/g;

// A Swift string literal starting at line[at] (its opening quote): its own text, every \( … \) left out (and any
// string inside one), and the index after its closing quote.
function swiftLiteral(line: string, at: number): { words: string; end: number } {
  let i = at + 1;
  let words = "";
  while (i < line.length && line[i] !== '"') {
    if (line[i] === "\\" && line[i + 1] === "(") {
      let depth = 1;
      i += 2;
      while (i < line.length && depth > 0) {
        if (line[i] === '"') {
          i = swiftLiteral(line, i).end;
          continue;
        }
        if (line[i] === "(") depth++;
        else if (line[i] === ")") depth--;
        i++;
      }
    } else if (line[i] === "\\") i += 2;
    else words += line[i++];
  }
  return { words, end: i + 1 };
}

// Whether a line of Swift shows words of its own where the app shows or says a string.
function swiftSays(line: string): boolean {
  const at = (re: RegExp, has: RegExp) => [...line.matchAll(re)].some((m) => has.test(swiftLiteral(line, m.index! + m[0].length).words));
  return at(SWIFT_SINK, /[A-Za-z]/) || at(SWIFT_BRANCH, /[A-Za-z].* |\s.*[A-Za-z]/);
}

function files(dir: string, ext: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p, ext) : p.endsWith(ext) ? [p] : [];
  });
}

function findings(): Map<string, number> {
  const found = new Map<string, number>();
  const scan = (f: string, says: (l: string) => boolean) => {
    const n = readFileSync(f, "utf8").split("\n").filter((l) => says(l) && !/^\s*\/\//.test(l)).length;
    if (n) found.set(relative(REPO, f), n);
  };
  for (const f of files(join(REPO, "src"), ".ts")) scan(f, (l) => TS_SINK.test(l));
  for (const f of files(join(REPO, "app", "Sources"), ".swift")) if (!f.endsWith("Copy.swift")) scan(f, swiftSays);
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

  test("Swift: words of its own where the app says a string count; layout, ids and Copy don't", () => {
    for (const l of [
      'Text("Needs you").font(.headline)',
      'Button("Quit") { quit() }',
      'a.messageText = "Quit taskbox?"',
      'return Reply(why: "taskbox closed the connection")',
      'Text("\\(name) wants to pair")',
      'note = "Pair with \\(peer)"',
      'Text(asked ? x : y ?? "not paired yet")',
      'Button(kind == .report ? "Make another" : x)',
      'let x = y ?? "not paired"',
      'Text("\\(i.private == true ? "Private " : "")Job \\(i.id)")',
    ])
      expect([l, swiftSays(l)]).toEqual([l, true]);
    for (const l of [
      "Text(Copy.appMenuNeedsYou)",
      'Text("\\(name): \\(status)")',
      'Text("\\(count)").monospacedDigit()',
      'let id = Bundle.main.bundleIdentifier ?? "is.seams.taskbox"',
      'Button(Copy.appApprove) { act { await Agent.send(["type": "resume"]) } }',
      'if n.action == "Pair again" {',
    ])
      expect([l, swiftSays(l)]).toEqual([l, false]);
  });
});
