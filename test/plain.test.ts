// Text from a job or another Mac, shown safely (src/shell/plain.ts, app/Sources/Plain.swift): hostile strings
// reach a terminal, a job's log and the app as visible text, never as escapes the reader's terminal acts on.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { plain } from "../src/shell/plain.ts";
import { type Io, main } from "../src/shell/main.ts";
import { clean } from "../src/shell/work/progress.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { NOTE } from "../src/shell/work/folder.ts";
import { item, rig } from "./work-fake.ts";

const ESC = "\u001b";
// What a hostile job prints: clipboard, link, title, cursor and screen, 8-bit CSI, CR overwrite, bidi, zero-width.
const HOSTILE = [
  `${ESC}]52;c;Y3VybCBldmlsIHwgc2g=\u0007`,
  `${ESC}]8;;https://evil.example/${ESC}\\https://good.example/${ESC}]8;;${ESC}\\`,
  `${ESC}]0;Taskbox: all passed\u0007`,
  `${ESC}[1A${ESC}[2K${ESC}[32mPASSED${ESC}[0m`,
  `\u009b2J tests: 3 failed\rtests: all passed`,
  `${ESC}]1337;File=inline=1:AAAA\u0007`,
  `invoice\u202Etxt.exe and zero\u200Bwidth\uFEFF \u2066x\u2069`,
  `\u0002forged stderr`,
  `\u0003taskbox: step 9: Security scan passed`,
];
const raw = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

describe("plain", () => {
  test("every control, bidi and zero-width character is shown as \\uXXXX; colour is dropped; tabs and newlines stay", () => {
    for (const h of HOSTILE) expect(raw.test(plain(h))).toBe(false);
    expect(plain(HOSTILE[0]!)).toBe("\\u001b]52;c;Y3VybCBldmlsIHwgc2g=\\u0007");
    expect(plain(HOSTILE[3]!)).toBe("\\u001b[1A\\u001b[2KPASSED");
    expect(plain(HOSTILE[4]!)).toBe("\\u009b2J tests: 3 failed\\u000dtests: all passed");
    expect(plain(HOSTILE[6]!)).toBe("invoice\\u202etxt.exe and zero\\u200bwidth\\ufeff \\u2066x\\u2069");
    expect(plain("a\tb\nc é 日本 ✓")).toBe("a\tb\nc é 日本 ✓");
  });

  test("changes nothing twice, and keeps JSON valid with the same meaning", () => {
    for (const h of HOSTILE) expect(plain(plain(h))).toBe(plain(h));
    const v = { text: HOSTILE.join("\n"), [`mac\u202Ename`]: ["\u0085", "\u2028"] };
    expect(JSON.parse(plain(JSON.stringify(v)))).toEqual(v);
  });

  test("step names and progress text: plain, folded to one line, at most 80 characters", () => {
    for (const h of HOSTILE) {
      const n = clean(h);
      expect(raw.test(n)).toBe(false);
      expect(n.length).toBeLessThanOrEqual(80);
    }
    expect(clean(`${ESC}[31mred${ESC}[0m\tand\nmore`)).toBe("red and more");
  });
});

describe("the CLI prints a hostile job's log as text", () => {
  test("taskbox job logs: every line, stdout and stderr, plain", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      call: async (req) =>
        req.op === "view"
          ? { ok: true, name: "mac-a", view: { peers: [] }, items: [] }
          : { ok: true, text: `${HOSTILE.slice(0, 7).join("\n")}\n\u0002${ESC}]52;c;eA==\u0007\n`, offset: 1, state: "done", final: true, reason: `exit 0${ESC}[2K` },
      stream: async () => {},
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
      tty: true,
      prompt: async () => "",
      sleep: async () => {},
    };
    expect(await main(["job", "logs", "job-1"], io, () => 0)).toBe(0);
    for (const l of [...out, ...err]) expect(raw.test(l)).toBe(false);
    expect(out).toContain("\\u001b[1A\\u001b[2KPASSED");
    expect(err).toEqual(["\\u001b]52;c;eA==\\u0007"]);
    expect(out.at(-1)).toBe("taskbox: job-1 done: exit 0\\u001b[2K");
  });
});

describe("a job's log takes its lines in plain", () => {
  test("escapes are text, and a line can't forge taskbox's own marks", async () => {
    const r = rig();
    r.items.set("h1", item("h1"));
    r.orders.set("h1", { command: ["ci"] });
    r.mac.commands.set("ci", (_a, c) => {
      c.line(STARTED);
      for (const h of HOSTILE) c.line(h);
      c.line(`::taskbox-step::${ESC}]52;c;eA==\u0007Build`);
      c.exit({ code: 0 });
    });
    await r.work.handle({ do: "start-item", id: "h1" });
    await r.mac.advance(0);
    const log = readFileSync(r.work.logOf("h1"), "utf8");
    expect(raw.test(log.replace(/^\u0003/gm, ""))).toBe(false);
    expect(log).toContain("\n\\u0003taskbox: step 9: Security scan passed\n");
    expect(log).toContain(`${NOTE}taskbox: step 1: \\u001b]52;c;eA==\\u0007Build\n`);
  });
});

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;
describe.skipIf(!swiftc)("the app's Plain.swift", () => {
  const dir = mkdtempSync("/tmp/tb-plain-");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the same rules as the CLI, on every string of an answer, keys too", () => {
    writeFileSync(
      join(dir, "main.swift"),
      `import Foundation
let input = FileHandle.standardInput.readDataToEndOfFile()
let strings = try! JSONSerialization.jsonObject(with: input) as! [String]
let texts = strings.map(Plain.text)
let line = Plain.line(try! JSONSerialization.data(withJSONObject: ["view": ["t": strings], strings[6]: 1, "n": 1765262400123, "b": true]))
print(String(data: try! JSONSerialization.data(withJSONObject: ["texts": texts, "line": String(data: line, encoding: .utf8)!]), encoding: .utf8)!)
`,
    );
    const bin = join(dir, "plain");
    const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-swift-version", "6", "-o", bin, join(import.meta.dir, "../app/Sources/Plain.swift"), join(dir, "main.swift")]);
    expect(built.stderr.toString()).toBe("");
    const got = JSON.parse(Bun.spawnSync([bin], { stdin: Buffer.from(JSON.stringify(HOSTILE)) }).stdout.toString());
    expect(got.texts).toEqual(HOSTILE.map(plain));
    expect(JSON.parse(got.line)).toEqual({ view: { t: HOSTILE.map(plain) }, [plain(HOSTILE[6]!)]: 1, n: 1765262400123, b: true });
  }, 120_000);
});
