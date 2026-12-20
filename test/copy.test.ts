// The copy table (src/copy/copy.ts): say() fills it in, Copy.swift is generated from it and up to date, its words
// keep the house rules, and refusals carry a code that callers act on instead of the words. Then the copy lint, in
// report mode: user-facing literals still outside the table, listed per file. A directory in ENFORCED fails on any.
// src/engine and src/shell have a stricter scan: any wordy literal there is in the table, or marked // not copy: why.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { COPY, type Entry, OWN_BUG, say, slotsOf } from "../src/copy/copy.ts";
import { BUG, CODES } from "../src/engine/index.ts";
import { spawnSync } from "node:child_process";
import { COPY_END, COPY_START, GO_PATH, GO_PINS_PATH, goPins, goSource, ROOT_BUG, ROOT_SCRIPTS, type RootScript, shBlock, shName, SWIFT_PATH, swift, swiftName, withBlock, writeSwift } from "../scripts/copy.ts";
import { open, seal } from "../src/shell/wire.ts";
import { FakeClock, installed, mac, Net, confirm, settle, id } from "./shell-kit.ts";

const REPO = join(import.meta.dir, "..");
const entries = Object.entries(COPY) as [string, Entry][];

describe("the copy table", () => {
  test("say() fills each slot, and {BUG} with where to report it", () => {
    expect(say("peer.not-paired", { me: "mac-b" })).toBe("this Mac isn't paired with mac-b: pair again");
    expect(say("app.refused-no-reason")).toBe(`taskbox refused, without a reason: ${BUG}`);
    expect(say("wire.too-big")).toBe("too big");
  });

  test("app/Sources/Copy.swift is made from the table, not committed: an app entry is a Swift member, a bug says where to report it", () => {
    writeSwift();
    expect(readFileSync(SWIFT_PATH, "utf8")).toBe(swift());
    expect(swift()).toContain(`static let ${swiftName("app.refused-no-reason")} = "taskbox refused, without a reason: \\(Copy.bug)"`);
    expect(readFileSync(join(REPO, ".gitignore"), "utf8").split("\n")).toContain("app/Sources/Copy.swift");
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

  test("each id is in one file of src/copy only: a second would silently replace the first", () => {
    const ids = files(join(REPO, "src", "copy"), ".ts").flatMap((f) => [...readFileSync(f, "utf8").matchAll(/^  "([a-z0-9.-]+)": \{/gm)].map((m) => m[1]!));
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  // An id is used when TS or Go names it in quotes (say("id"), or an id chosen first and said after), the app says
  // it, or (root's) its script calls its function outside the generated lines.
  test("every entry is used: named in TS or Go, by Copy in the app, or by its root script", () => {
    const ts = [...files(join(REPO, "src"), ".ts").filter((f) => !f.includes("/src/copy/")), ...files(join(REPO, "go"), ".go").filter((f) => !f.endsWith("_gen.go"))].map((f) => readFileSync(f, "utf8")).join("\n");
    const sw = files(join(REPO, "app", "Sources"), ".swift").filter((f) => !f.endsWith("Copy.swift")).map((f) => readFileSync(f, "utf8")).join("\n");
    const root = (id: string) => {
      const script = id.slice(0, id.indexOf(".")) as RootScript;
      return script in ROOT_SCRIPTS && new RegExp(`\\b${shName(id)}\\b`).test(outsideBlock(readFileSync(ROOT_SCRIPTS[script], "utf8")));
    };
    const unused = entries.filter(([id, e]) => !ts.includes(`"${id}"`) && !(e.app && sw.includes(`Copy.${swiftName(id)}`)) && !root(id)).map(([id]) => id);
    expect(unused).toEqual([]);
  });
});

// A root script less its generated copy lines.
const outsideBlock = (src: string): string => src.slice(0, src.indexOf(COPY_START)) + src.slice(src.indexOf(COPY_END) + COPY_END.length);

// What runs as root (the pkg's preinstall and postinstall, Remove's script in Uninstall.swift) says root.ts's words
// through the functions bun run copy writes into it. Where it prints (echo, say, add), a literal of its own that
// reads as words is copy left behind, unless a "# not copy: why" is on its line or the line above.
const SH_SINK = /(?:^|[\s;&|{(])(?:echo|say|add [a-z]+)\s+"((?:[^"\\]|\\.)*)"/g;
export function shUnmarked(src: string): string[] {
  const lines = outsideBlock(src).split("\n");
  const marked = (i: number) => /# not copy: \S/.test(lines[i] ?? "") || /# not copy: \S/.test(lines[i - 1] ?? "");
  return lines.flatMap((l, i) => {
    if (/^\s*#/.test(l) || marked(i)) return [];
    const words = [...l.matchAll(SH_SINK)].map((m) => m[1]!.replace(/\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, "\0").replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9*@#?]/g, "\0"));
    return words.filter((w) => WORDY.test(w)).map(() => `${i + 1}: ${l.trim()}`);
  });
}

describe("where to report a bug, said once", () => {
  test("every entry's own {BUG} can be dropped, leaving words that still end well", () => {
    for (const [id, e] of Object.entries(COPY) as [string, Entry][]) {
      if (!e.text.includes("{BUG}")) continue;
      const left = e.text.replace(OWN_BUG, "");
      expect({ id, left: left.includes("{BUG}") }).toEqual({ id, left: false });
      expect({ id, end: /[\s,:;]$/.test(left) }).toEqual({ id, end: false });
    }
  });

  test("a bug inside a bug names the link once: the key's failure, unhandled, and as the app shows it", () => {
    const inner = say("key.didnt-sign", { what: "ssh-keygen exit 255: Signing (stdin) failed: invalid format" });
    expect(inner).toBe(`this Mac's key didn't sign (ssh-keygen exit 255: Signing (stdin) failed: invalid format): ${BUG}`);
    expect(say("log.bug-plain", { why: inner })).toBe(`bug: ${inner}.`);
    expect(say("agent.unhandled", { why: inner })).toBe(`taskbox hit an error nothing handled (${inner}) and carried on.`);
    expect(say("net.cant-answer", { at: "1.2.3.4", why: inner })).toBe(`can't answer other Macs on 1.2.3.4: ${inner}. Is another taskbox running?`);
    expect(say("log.bug-plain", { why: "disk full" })).toBe(`bug: disk full. This is ${BUG}.`);
  });
});

describe("the Go port's words", () => {
  test("go/internal/copy/copy_gen.go is what scripts/copy.ts makes now: run bun run copy", () => {
    expect(readFileSync(GO_PATH, "utf8") === goSource()).toBe(true);
  });
  test("go/internal/cli/pins_gen.go holds versions.json's images now: run bun run copy", () => {
    expect(readFileSync(GO_PINS_PATH, "utf8")).toBe(goPins());
  });
});

describe("root's words", () => {
  test("each root script's copy lines are what scripts/copy.ts makes now: run bun run copy", () => {
    for (const [script, path] of Object.entries(ROOT_SCRIPTS) as [RootScript, string][]) {
      const src = readFileSync(path, "utf8");
      expect([script, withBlock(script, src) === src]).toEqual([script, true]);
      expect(src).toContain(shBlock(script));
    }
  });

  test("a function prints its words, each slot filled in order, a slot said twice the same, and shell characters as they are", () => {
    const sh = (script: RootScript, call: string) => spawnSync("/bin/sh", ["-c", `${shBlock(script)}\n${call}`], { encoding: "utf8" }).stdout;
    expect(sh("postinstall", 'c_softnet_not_placed "/L/A b/network/softnet" \'$HOME `x`\'')).toBe(say("postinstall.softnet-not-placed", { file: "/L/A b/network/softnet", dir: "$HOME `x`" }));
    expect(sh("postinstall", 'c_network_not_roots "/d"')).toBe("/d isn't a folder of root's alone, so Softnet wasn't set up: VM jobs wait for it. Delete /d, then open the installer again.");
    expect(sh("preinstall", 'c_path_line "/Users/a/.zprofile"')).toBe('the PATH line marked "added by taskbox" in /Users/a/.zprofile: it does nothing now, delete it when you like');
    expect(sh("postinstall", 'c_cant_write "/x"')).toBe(`can't write /x. This is ${ROOT_BUG}.`);
    expect(ROOT_BUG).toContain("/var/log/install.log");
  });

  test("the scan sees words where a script prints, and not paths, variables or marked lines", () => {
    const src = ['say "two words"', 'echo "removed: $(c_x "$a b")"', 'add missed "$f couldn\'t be deleted"', 'say "$DIR/network"', 'echo "taskbox says: $*" # not copy: a tag', "# say \"a comment\""].join("\n");
    expect(shUnmarked(`${COPY_START}\n${COPY_END}\n${src}`)).toEqual(['2: say "two words"', '4: add missed "$f couldn\'t be deleted"']);
  });

  test("the root scripts hold no words outside the copy table: move them to src/copy/root.ts", () => {
    for (const path of Object.values(ROOT_SCRIPTS)) expect([relative(REPO, path), shUnmarked(readFileSync(path, "utf8"))]).toEqual([relative(REPO, path), []]);
  });
});

describe("codes, not words", () => {
  test("every way open() refuses a message carries a code", async () => {
    const clock = new FakeClock();
    const a = mac("mac-a", { clock, net: new Net() });
    const env = await seal(a.key, { kind: "status", from: id("mac-a"), to: id("mac-b"), at: clock.now(), body: {} });
    const code = (raw: unknown, o: { key?: string; now?: number } = {}) => {
      const r = open(raw, id("mac-b"), o.now ?? clock.now(), () => ("key" in o ? o.key : a.key.key));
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
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "mac-b", a.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", b.agent.pairing()[0]!.code);
    await settle();
    expect(a.agent.model.machines[id("mac-b")]?.state).toBe("ready");
    delete b.agent.model.machines[id("mac-a")];
    if (reword) {
      const receive = b.agent.receive.bind(b.agent);
      b.agent.receive = async (e, from) => {
        const back = JSON.parse(((await receive(e, from)) as { m: string }).m);
        reword(back.body);
        const { v: _, ...m } = back;
        return seal(b.key, m);
      };
    }
    const why = await a.agent.readPeer(id("mac-b"));
    return { why, pairing: a.agent.model.machines[id("mac-b")]?.state };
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
    expect((await forgotten((b) => void delete b.code)).pairing).not.toBe("ready");
    expect((await forgotten((b) => (delete b.code, (b.refused = "something else")))).pairing).toBe("ready");
  });
});

// The copy lint. Report mode: it lists, it doesn't fail, until a directory joins ENFORCED as its words move.
// src/engine and src/shell have their own, stricter check below, which every string there passes (this one
// flags their codes too, such as why: "offline").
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

// The engine says nothing in its own words: every string in src/engine that reads as words (two words, or a word
// beside a filled-in value) comes from say(). A guard that only tells a row apart, and is never shown, is a code
// ("lease-current"). Left out, with reason: comments; report.ts, which is {BUG} itself; the spec's own words (a
// row's trigger, an invariant's name), which only docs/state-machine.md shows; and the headline's word and each
// action ("Needs you", "Pair again"), which the app and diagnose.ts match on (and the engine compares), so
// they are signals, not copy.
const ENGINE_SIGNAL = /(\b(trigger|name|action|fix|word):\s*|===\s*|\bWORDS = \[.*)$/;
const WORDY = /[A-Za-z]{2,} [A-Za-z\0]|[A-Za-z\0] [A-Za-z]{2,}/;

// Every string and template literal in a TS source, with ${...} as \0, and the code before it on its line.
function literals(src: string): { line: number; text: string; before: string }[] {
  const out: { line: number; text: string; before: string }[] = [];
  let i = 0;
  const push = (at: number, text: string) => {
    const start = src.lastIndexOf("\n", at - 1) + 1;
    out.push({ line: src.slice(0, at).split("\n").length, text, before: src.slice(start, at) });
  };
  const template = () => {
    const at = i++;
    let text = "";
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") (text += src[i + 1]), (i += 2);
      else if (src[i] === "$" && src[i + 1] === "{") (i += 2), code(true), (text += "\0");
      else text += src[i++];
    }
    i++;
    push(at, text);
  };
  // A / starts a regex literal, not a division, after an operator, a bracket or a keyword such as return.
  const regexHere = () => {
    const before = src.slice(Math.max(0, i - 12), i).trimEnd();
    return !before || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) || /\b(return|typeof|case|of|in|void|yield|await)$/.test(before);
  };
  // Skips a regex literal: its own quotes and slashes aren't strings.
  const regex = () => {
    i++;
    while (i < src.length && src[i] !== "/" && src[i] !== "\n") {
      if (src[i] === "\\") i += 2;
      else if (src[i] === "[") {
        while (i < src.length && src[i] !== "]") i += src[i] === "\\" ? 2 : 1;
        i++;
      } else i++;
    }
    i++;
    while (/[a-z]/.test(src[i] ?? "")) i++;
  };
  // Code up to the end, or (inside a template) to the } that closes its ${.
  function code(inner: boolean): void {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "/" && src[i + 1] === "/") i = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
      else if (c === "/" && src[i + 1] === "*") i = src.indexOf("*/", i) + 2;
      else if (c === "/" && regexHere()) regex();
      else if (c === '"' || c === "'") {
        const at = i++;
        let text = "";
        while (i < src.length && src[i] !== c) text += src[i] === "\\" ? src[(i += 2) - 1] : src[i++];
        i++;
        push(at, text);
      } else if (c === "`") template();
      else if (inner && c === "{") depth++, i++;
      else if (inner && c === "}" && depth-- === 0) return void i++;
      else i++;
    }
  }
  code(false);
  return out;
}

function engineWords(): string[] {
  return files(join(REPO, "src", "engine"), ".ts")
    .filter((f) => !f.endsWith("/report.ts"))
    .flatMap((f) => literals(readFileSync(f, "utf8")).filter((l) => WORDY.test(l.text) && !ENGINE_SIGNAL.test(l.before)).map((l) => `${relative(REPO, f)}:${l.line}: ${l.text}`));
}

// src/shell is held to the same. A string there that is code, not words (a script run in a VM, a path, a pattern
// matched in a tool's output, a page's markup), says so with a "// not copy: why" on its line or the line above.
const NOT_COPY = /\/\/ not copy: \S/;
export function unmarked(src: string): { line: number; text: string }[] {
  const lines = src.split("\n");
  const marked = (n: number) => NOT_COPY.test(lines[n - 1] ?? "") || NOT_COPY.test(lines[n - 2] ?? "");
  return literals(src).filter((l) => WORDY.test(l.text) && !ENGINE_SIGNAL.test(l.before) && !marked(l.line));
}

function shellWords(): string[] {
  return files(join(REPO, "src", "shell"), ".ts").flatMap((f) => unmarked(readFileSync(f, "utf8")).map((l) => `${relative(REPO, f)}:${l.line}: ${l.text}`));
}

describe("the engine's words", () => {
  test("the scan sees words in strings and templates, and not in comments, signals or values alone", () => {
    const src = ['const a = "two words";', "// a comment with words", 'const b = `by ${who}`;', "const c = `${n} ${one}`;", 'x({ action: "Pair again" });', "const d = 'one';", 'const e = `${a ? `nested words` : ""}`;'].join("\n");
    const found = literals(src).filter((l) => WORDY.test(l.text) && !ENGINE_SIGNAL.test(l.before)).map((l) => l.text);
    expect(found).toEqual(["two words", "by \0", "nested words"]);
  });

  test("src/engine holds no words outside the copy table: move them to src/copy/engine.ts and say() them", () => {
    expect(engineWords()).toEqual([]);
  });
});

describe("the shell's words", () => {
  test("a regex's quotes aren't strings, and a marked line isn't words", () => {
    const src = ['const a = /isn\'t paired with/.test(x) ? "two words" : "";', "// not copy: a script for the VM", 'const b = "exec tar -cf -";', 'const d = x / 2 + "three more words";', 'const c = "exec tar -xf -"; // not copy: a script'].join("\n");
    expect(unmarked(src).map((l) => l.text)).toEqual(["two words", "three more words"]);
  });

  test("src/shell holds no words outside the copy table: move them to src/copy/shell.ts and say() them", () => {
    expect(shellWords()).toEqual([]);
  });
});
