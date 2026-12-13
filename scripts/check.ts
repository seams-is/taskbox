// The checks a change needs, in one command: install (frozen), then typecheck and the copy and spec checks beside
// the tests, run as CI runs them (bun test --concurrent --parallel). Run it through scripts/check.sh, which brings
// bun at its pin.
//   scripts/check.sh                   everything: the whole suite
//   scripts/check.sh --affected        only the tests the change reaches (vs --base, default origin/main)
//   scripts/check.sh --no-tests        the checks without tests
//   scripts/check.sh FILE...           those test files
//   scripts/check.sh --list            the tests --affected would run, or "all"
//   scripts/check.sh --on MAC [...]    the same in a macOS VM on MAC: the working tree is sent, uncommitted
//                                      changes too, and with --affected the tests are picked here
// --affected follows imports and the paths a file names, from each changed file to the tests that reach it. A
// change to config, the lockfile, the test kits or this script runs the whole suite.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const BUN = process.execPath;
const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const value = (f: string) => {
  const i = args.indexOf(f);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) die(`${f} needs a value`);
  args.splice(i, 2);
  return v;
};
function die(why: string): never {
  console.error(`check: ${why}`);
  process.exit(2);
}
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

// A change to one of these can change any test's result.
const WHOLE = new Set(["package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "test/setup.ts", "test/tmpclean.ts", "scripts/check.ts", "scripts/check.sh"]);
const TIMES = "node_modules/.cache/workshop-check/timings.json"; // each test file's time in the last run
const wholeSuite = (f: string) => WHOLE.has(f) || /^test\/[^/]+-kit\.ts$/.test(f);

function git(...a: string[]): string {
  const r = Bun.spawnSync(["/usr/bin/git", ...a], { cwd: REPO, stderr: "pipe" });
  if (r.exitCode !== 0) die(`git ${a.join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}
const lines = (s: string) => s.split("\n").filter(Boolean);
const trackedAndNew = () => lines(git("ls-files", "-co", "--exclude-standard")).filter((f) => existsSync(join(REPO, f)));

// The test files the change since base reaches, or "all".
function affected(base: string): string[] | "all" {
  const from = git("merge-base", base, "HEAD").trim();
  const changed = [...new Set([...lines(git("diff", "--name-only", from)), ...lines(git("ls-files", "-o", "--exclude-standard"))])];
  if (changed.some(wholeSuite)) return "all";
  const files = trackedAndNew();
  const known = new Set(files);
  const byName = new Map<string, string[]>(); // a file's or folder's name, to the files it covers
  const add = (k: string, f: string) => byName.set(k, [...(byName.get(k) ?? []), f]);
  for (const f of files) {
    add(basename(f), f);
    for (let d = dirname(f); d !== "."; d = dirname(d)) add(basename(d), f), add(`${d}/`, f);
  }
  // What a module depends on: what it imports, and every file or folder a string in it names (a test that reads
  // app/Sources, runs src/shell/bin.ts or walks src). Over-approximate on purpose: a missed test is worse than an extra.
  const users = new Map<string, Set<string>>();
  for (const m of files.filter((f) => /\.(ts|tsx)$/.test(f))) {
    const text = readFileSync(join(REPO, m), "utf8");
    const walks = /\breaddir(Sync)?\(|\bGlob\(|ls-files/.test(text); // only a module that lists a folder depends on what is in it
    for (const lit of text.matchAll(/"([^"\n]{1,200})"|'([^'\n]{1,200})'|`([^`]{1,300})`/g)) {
      for (const piece of (lit[1] ?? lit[2] ?? lit[3]!).split(/\$\{[^}]*\}/)) {
        const p = piece.trim();
        if (!/^[\w.@/-]+$/.test(p) || !/[A-Za-z]/.test(p)) continue;
        let hits: string[] = [];
        if (p.includes("/")) {
          for (const c of [relative(REPO, resolve(REPO, dirname(m), p)), p.replace(/^(\.\.?\/)+|^\//, "").replace(/\/$/, "")]) {
            if (known.has(c)) hits.push(c);
            else if (walks) hits.push(...(byName.get(`${c}/`) ?? []));
          }
        } else hits = (byName.get(p) ?? []).filter((f) => walks || basename(f) === p);
        for (const h of hits) if (h !== m) (users.get(h) ?? users.set(h, new Set()).get(h)!).add(m);
      }
    }
  }
  const seen = new Set(changed);
  const queue = [...changed];
  while (queue.length) for (const u of users.get(queue.pop()!) ?? []) if (!seen.has(u)) seen.add(u), queue.push(u);
  return [...seen].filter((f) => /^test\/.*\.test\.ts$/.test(f) && known.has(f)).sort();
}

// The run, in a macOS VM on mac: the working tree as it is (tracked and new files, not ignored ones), and the
// tests picked here.
async function onMac(mac: string, rest: string[]): Promise<number> {
  const stage = mkdtempSync(join(tmpdir(), "workshop-check-"));
  try {
    // The Swift probes' builds and the tests' times go too: a VM starts with neither.
    const kept = ["node_modules/.cache/workshop-swift", TIMES].filter((f) => existsSync(join(REPO, f)));
    const list = [...trackedAndNew(), ...kept].join("\0");
    const pack = Bun.spawn(["/usr/bin/tar", "-cf", "-", "--null", "-T", "-"], { cwd: REPO, stdin: new Blob([list]), stdout: "pipe" });
    const unpack = Bun.spawn(["/usr/bin/tar", "-xf", "-", "-C", stage], { stdin: pack.stdout });
    if ((await pack.exited) !== 0 || (await unpack.exited) !== 0) die("couldn't copy the working tree to send it");
    const argv = ["workshop", "run", "--kind", "macos", "--on", mac, "--no-secrets", "--memory", "8", "--source", stage, "--", "/bin/bash", "scripts/check.sh", ...rest];
    console.log(`check: ${argv.join(" ")}`);
    return await Bun.spawn(argv, { stdio: ["ignore", "inherit", "inherit"] }).exited;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

interface Done {
  name: string;
  ok: boolean;
  ms: number;
  out: string;
}
async function step(name: string, argv: string[], limitMs: number, env?: Record<string, string>): Promise<Done> {
  const t = performance.now();
  const p = Bun.spawn(argv, { cwd: REPO, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: limitMs, env: { ...process.env, ...env } });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  const late = p.signalCode ? `\n(stopped after ${secs(limitMs)}: ${p.signalCode})` : "";
  return { name, ok: code === 0, ms: performance.now() - t, out: `${o}${e}${late}` };
}
function report(d: Done, extra = "") {
  console.log(`${d.ok ? "ok  " : "FAIL"} ${secs(d.ms).padStart(6)}  ${d.name}${extra}`);
  if (!d.ok) console.log(`${d.out.trimEnd()}\n`);
}

// The tests as CI runs them: each file in a process of its own across the cores, every test of a file at once,
// the slowest files first by the last run's times.
async function tests(files: string[] | "all"): Promise<boolean> {
  const p = Bun.spawn([BUN, "test", "--concurrent", "--parallel", `--timings=${TIMES}`, "--update-timings", ...(files === "all" ? [] : files.map((f) => `./${f}`))], {
    cwd: REPO,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 30 * 60_000,
  });
  return (await p.exited) === 0;
}

async function main(): Promise<number> {
  const mac = value("--on");
  const base = value("--base") ?? "origin/main";
  const files = args.filter((a) => !a.startsWith("--"));
  for (const f of files) if (!existsSync(join(REPO, f))) die(`no test file ${f}`);
  const pick = (): string[] | "all" => (files.length ? files : flag("--affected") ? affected(base) : "all");

  if (flag("--list")) {
    const p = pick();
    console.log(p === "all" ? "all" : p.join("\n"));
    return 0;
  }
  if (mac) {
    if (flag("--no-tests")) return onMac(mac, ["--no-tests"]);
    const p = pick();
    if (p !== "all" && !p.length) return onMac(mac, ["--no-tests"]);
    return onMac(mac, p === "all" ? [] : p);
  }

  const start = performance.now();
  const install = await step("bun install --frozen-lockfile", [BUN, "install", "--frozen-lockfile"], 10 * 60_000);
  report(install);
  if (!install.ok) return 1;
  const chosen = flag("--no-tests") ? [] : pick();
  if (chosen !== "all") console.log(`check: ${chosen.length} test file${chosen.length === 1 ? "" : "s"}${flag("--affected") ? ` reached by the change since ${base}` : ""}`);
  // The checks' output waits for the tests', so the two don't interleave.
  const checks = Promise.all([
    step("typecheck", [BUN, "node_modules/typescript/bin/tsc", "--noEmit"], 10 * 60_000),
    step("copy --check", [BUN, "scripts/copy.ts", "--check"], 60_000),
    step("spec --check", [BUN, "scripts/spec.ts", "--check"], 60_000),
  ]);
  const tested = chosen === "all" || chosen.length ? await tests(chosen) : true;
  const done = await checks;
  done.forEach((d) => report(d));
  const ok = tested && done.every((d) => d.ok);
  console.log(`check: ${ok ? "passed" : "FAILED"} in ${secs(performance.now() - start)}`);
  return ok ? 0 : 1;
}

process.exit(await main());
