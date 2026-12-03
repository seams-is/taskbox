// What a command is, and how a command line is read. Each noun's commands are one file in src/cmd/, named in src/cmd/index.ts.
// A file there imports types and small helpers only: its handlers import what they run when they run, so the agent account's
// shell can read every command's name and flags without loading the box.
import type { Paths } from "./config.ts";
import { isSignedWord } from "./core/word.ts";
import type { OpsDeps } from "./ops.ts";
import type { Sys } from "./sys.ts";
import { cli } from "./copy/index.ts";

export const EXIT = { ok: 0, failed: 1, usage: 2, timeout: 3, denied: 4, interrupted: 130 } as const;

// Every command takes the flags it declares and refuses the others with exit 2.
export const GLOBAL_FLAGS = {
  json: { names: ["--json"] },
  watch: { names: ["-w", "--watch"] },
  follow: { names: ["-f", "--follow"] },
  timeout: { names: ["--timeout"], value: "DURATION" },
  detach: { names: ["--detach"] },
  force: { names: ["--force"] },
  yes: { names: ["-y", "--yes"] },
  dryRun: { names: ["--dry-run"] },
  box: { names: ["--box"], value: "NAME" },
  since: { names: ["--since"], value: "TIME" },
  until: { names: ["--until"], value: "TIME" },
  tail: { names: ["-n", "--tail"], value: "N" },
  signed: { names: ["--signed"], value: "WORD" },
  quiet: { names: ["-q", "--quiet"] },
  noInput: { names: ["--no-input"] },
} as const;
export type GlobalFlag = keyof typeof GLOBAL_FLAGS;
export const EVERY: readonly GlobalFlag[] = ["box", "quiet", "noInput"];
export const HELP_FLAGS: readonly string[] = ["-h", "--help"];
export const VERSION_FLAGS: readonly string[] = ["-V", "--version", "-v"];

const SHORT: Record<string, boolean> = { h: false, V: false, v: false };
for (const g of Object.values(GLOBAL_FLAGS)) for (const n of g.names) if (/^-[A-Za-z]$/.test(n)) SHORT[n[1]!] = "value" in g;

// -wq is -w -q, and -n5 is -n 5. Nothing after -- changes.
export function expand(argv: readonly string[]): string[] {
  const cut = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const one = (w: string): string[] | undefined => {
    const c = w[1]!;
    if (!(c in SHORT)) return undefined;
    if (w.length === 2) return [w];
    if (SHORT[c]) return [`-${c}`, w.slice(2)];
    const rest = one(`-${w.slice(2)}`);
    return rest && [`-${c}`, ...rest];
  };
  return [...argv.slice(0, cut).flatMap((w) => (/^-[A-Za-z]./.test(w) && one(w)) || [w]), ...argv.slice(cut)];
}

export function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

export function closest(word: string, words: readonly string[]): string | undefined {
  const bare = (w: string) => w.replace(/^-+/, "");
  let best: { w: string; d: number } | undefined;
  for (const w of new Set(words)) {
    const d = distance(bare(word).toLowerCase(), bare(w).toLowerCase());
    if (d <= 2 && d * 2 < Math.max(bare(w).length, 2) && (!best || d < best.d)) best = { w, d };
  }
  return best?.w;
}

export const didYouMean = (line: string | undefined, fallback: string = cli.typeHelpForCommands) => (line ? cli.didYouMean(line) : fallback);

export function duration(v: string): number | undefined {
  if (v === "0") return 0;
  const m = /^([1-9]\d{0,5})([smhd])$/.exec(v);
  if (!m) return undefined;
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}
const count = (v: string) => /^[1-9]\d{0,4}$/.test(v);
const GLOBAL_CHECKS: Partial<Record<GlobalFlag, (v: string) => boolean>> = {
  timeout: (v) => duration(v) !== undefined,
  tail: count,
  since: (v) => duration(v) !== undefined || /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.test(v),
  until: (v) => duration(v) !== undefined || /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.test(v),
  box: (v) => /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(v),
  signed: isSignedWord,
};

export interface Option {
  name: string;
  value?: string;
  check?: (v: string) => boolean;
  repeat?: boolean;
}

export type Role = "anyone" | "agent" | "pool" | "service" | "admin" | "owner" | "launchd";

export interface CommandSpec {
  path: string[];
  summary: string;
  who: Role[];
  flags?: GlobalFlag[];
  options?: Option[];
  args?: { name: string; min: number; max: number; check?: (v: string) => boolean };
  shell?: boolean;
  root?: boolean;
  internal?: boolean;
  typed?: boolean;
  sharedReads?: boolean;
  streams?: boolean;
  raw?: boolean;
  // Run without --signed it is an unsigned request any account may send, which gives nobody more of the box.
  unsigned?: true;
  // Its exit 1 is a verdict (check: a row failed), not a failure: the envelope carries the whole result.
  verdict?: boolean;
  file?: boolean | ((c: Ctx) => boolean);
  check?: (p: { args: string[]; opts: Values; flags: Partial<Record<GlobalFlag, string | true>> }) => string | undefined;
  namesFrom?: (c: Ctx) => string | undefined;
  did?: string;
  first?: (c: Ctx) => Promise<number | undefined>;
  early?: (c: Ctx) => Promise<Outcome>;
  run?: (c: BoxCtx) => Promise<Outcome>;
  // A signed command's own step after the guard answered, as the asker: diagnose reads the bundle the guard left for it.
  afterSigned?: (c: BoxCtx, o: Outcome) => Promise<Outcome>;
  answer?: (c: BoxCtx) => Promise<{ v3: Record<string, unknown>; exit: number; result?: Record<string, unknown> }>;
  linesFrom?: (result: Record<string, unknown>) => string[];
}

export const ERROR_CODES = ["usage", "renamed", "denied", "expired", "not-found", "busy", "refused-over-ssh", "signature", "unreachable", "timeout", "failed", "stale-state", "needs-confirm"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export const WHO = ["waits", "from-away", "at-the-box"] as const;
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  fix: string | null;
  who: (typeof WHO)[number] | null;
  replacement?: string;
}

export type Outcome =
  | number
  | {
      exit: number;
      result?: Record<string, unknown>;
      changed?: boolean;
      did?: string;
      next?: string;
      error?: ErrorBody;
    };

export interface CliDeps {
  sys(home: string): Sys;
  uid: number;
  serviceUid(service: string): Promise<number | undefined>;
  env: Record<string, string | undefined>;
  tty(argv: string[]): number;
  user(): string;
  ask(prompt: string): Promise<string>;
  say(line: string): void;
  root: string;
  chown?(path: string, uid: number, gid: number, recursive?: boolean): void;
  err?(line: string): void;
  terminal?(): boolean;
  redraws?(): boolean;
  watchRounds?: number;
  hostname?(): string;
  guardTicks?(): boolean;
  specs?: readonly CommandSpec[];
  rootUid?: number;
}

export type Values = Record<string, string | true | string[]>;

export interface Ctx {
  argv: string[];
  spec: CommandSpec;
  args: string[];
  opts: Values;
  flags: Partial<Record<GlobalFlag, string | true>>;
  json: boolean;
  answers: number;
  deps: CliDeps;
  uid: number;
  env: Record<string, string | undefined>;
  say(line: string): void;
  err(line: string): void;
  ask(prompt: string): Promise<string>;
  tty(argv: string[]): number;
  chown(path: string, uid: number, gid: number, recursive?: boolean): void;
  root: string;
  app: string;
  stream?(lines: string[], result?: Record<string, unknown>): void;
}

export interface BoxCtx extends Ctx {
  names: { project: string; service: string };
  own: Paths;
  p: Paths;
  S: string;
  cu: number | undefined;
  ops: OpsDeps;
  view: Paths;
}

export type Parsed =
  | { ok: true; spec: CommandSpec; path: string[]; args: string[]; opts: Values; flags: Partial<Record<GlobalFlag, string | true>>; help: boolean; version: boolean; answers?: string }
  | { ok: false; line: string; usage?: string; path?: string[]; hint?: string };

export function usage(s: CommandSpec): string {
  const parts = [`taskbox ${s.path.join(" ")}`];
  if (s.args) parts.push(s.args.min ? s.args.name : `[${s.args.name}]`);
  for (const o of s.options ?? []) parts.push(`[${o.name}${o.value ? ` ${o.value}` : ""}]${o.repeat ? cli.usageRepeat : ""}`);
  for (const f of s.flags ?? []) {
    if (f === "signed") continue; // the controller adds it
    const g = GLOBAL_FLAGS[f];
    parts.push(`[${g.names[0]}${"value" in g ? ` ${g.value}` : ""}]`);
  }
  return cli.usage(parts.join(" "));
}

const clean = (v: string) => v.replace(/[^\x20-\x7e]/g, "").slice(0, 40);

export function parse(specs: readonly CommandSpec[], argv: readonly string[]): Parsed {
  let spec: CommandSpec | undefined;
  for (const s of specs) if (s.path.every((w, i) => argv[i] === w) && (!spec || s.path.length > spec.path.length)) spec = s;
  if (!spec) {
    const first = argv[0] ?? "";
    const shown = specs.filter((s) => !s.internal);
    const nouns = shown.filter((s) => s.path.length > 1 && s.path[0] === first);
    if (nouns.length) {
      const next = argv[1];
      const near = next === undefined ? undefined : closest(next, nouns.map((s) => s.path[1]!));
      return { ok: false, line: next === undefined || next.startsWith("-") ? cli.needsCommand(clean(first)) : cli.noSuchSubcommand(clean(first), clean(next)), path: [first], hint: didYouMean(near && `taskbox ${first} ${near}`, cli.typeHelpFor(clean(first))) };
    }
    const near = closest(first, [...new Set(shown.map((s) => s.path[0]!))]);
    const whole = near && argv[1] !== undefined && shown.some((s) => s.path.length === 2 && s.path[0] === near && s.path[1] === argv[1]) ? `${near} ${argv[1]}` : near;
    return { ok: false, line: cli.noCommand(clean(first)), hint: didYouMean(whole && `taskbox ${whole}`) };
  }
  const path = spec.path;
  if (spec.raw) return { ok: true, spec, path, args: argv.slice(path.length), opts: {}, flags: {}, help: false, version: false };
  const rest = expand(argv.slice(path.length));
  const name = `taskbox ${path.join(" ")}`;
  const bad = (line: string, hint?: string): Parsed => ({ ok: false, line, usage: usage(spec), path, ...(hint ? { hint } : {}) });
  const flags: Partial<Record<GlobalFlag, string | true>> = {};
  const opts: Values = {};
  const args: string[] = [];
  let help = false;
  let version = false;
  let answers: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    // -- ends the flags: every word after it is one of the command's own, even one that starts with -.
    if (word === "--") {
      args.push(...rest.slice(i + 1));
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      args.push(word);
      continue;
    }
    const eq = word.indexOf("=");
    const flag = eq > 0 && word.startsWith("--") ? word.slice(0, eq) : word;
    const inline = eq > 0 && word.startsWith("--") ? word.slice(eq + 1) : undefined;
    const take = (what: string): string | Parsed => {
      if (inline !== undefined) return inline;
      const v = rest[i + 1];
      if (v === undefined || (v.startsWith("-") && v !== "0")) return bad(cli.flagNeeds(flag, what));
      i++;
      return v;
    };
    if (HELP_FLAGS.includes(flag)) help = true;
    else if (VERSION_FLAGS.includes(flag)) version = true;
    else if (flag === "--answers") {
      if (answers !== undefined) return bad(cli.answersTwice);
      const v = take(cli.aVersionSuchAs4);
      if (typeof v !== "string") return v;
      answers = v;
    } else {
      const g = (Object.keys(GLOBAL_FLAGS) as GlobalFlag[]).find((k) => (GLOBAL_FLAGS[k].names as readonly string[]).includes(flag));
      const o = (spec.options ?? []).find((x) => x.name === flag);
      if (g) {
        if (!EVERY.includes(g) && !(spec.flags ?? []).includes(g)) return bad(cli.doesntTake(name, flag), cli.typeHelpOptions(name));
        if (flags[g] !== undefined) return bad(cli.givenTwice(flag));
        const def = GLOBAL_FLAGS[g];
        if ("value" in def) {
          const v = take(def.value === "N" ? cli.aNumber : def.value === "DURATION" ? cli.aTimeSuchAs : cli.aValue(def.value.toLowerCase()));
          if (typeof v !== "string") return v;
          if (GLOBAL_CHECKS[g] && !GLOBAL_CHECKS[g]!(v)) return bad(cli.flagDoesntTake(flag, clean(v)));
          flags[g] = v;
        } else if (inline !== undefined) return bad(cli.takesNoValue(flag));
        else flags[g] = true;
      } else if (o) {
        const key = o.name.replace(/^-+/, "");
        if (opts[key] !== undefined && !o.repeat) return bad(cli.givenTwice(flag));
        if (o.value) {
          const v = take(o.value.toLowerCase().replace(/_/g, " "));
          if (typeof v !== "string") return v;
          if (o.check && !o.check(v)) return bad(cli.flagDoesntTake(flag, clean(v)));
          opts[key] = o.repeat ? [...((opts[key] as string[] | undefined) ?? []), v] : v;
        } else if (inline !== undefined) return bad(cli.takesNoValue(flag));
        else opts[key] = true;
      } else {
        const known = [...(spec.flags ?? []).filter((f) => f !== "signed"), ...EVERY].flatMap((f) => [...GLOBAL_FLAGS[f].names]).filter((n) => n.startsWith("--"));
        const near = closest(flag, [...known, ...(spec.options ?? []).map((x) => x.name), "--help"]);
        return bad(cli.doesntTake(name, clean(flag)), didYouMean(near && `${name} ${near}`, cli.typeHelpOptions(name)));
      }
    }
  }
  if (!help && !version) {
    const a = spec.args;
    const max = a?.max ?? 0;
    if (args.length > max) return bad(max ? cli.takesAtMost(name, max === 1 ? cli.oneWord(a!.name) : cli.manyWords(max)) : args[0]!.startsWith("-") ? cli.takesNoWord(name) : cli.takesNoWordNotFlag(name, clean(args[0]!)));
    if (a && args.length < a.min) return bad(cli.needsWord(name, a.name));
    if (a?.check) for (const v of args) if (!a.check(v)) return bad(cli.doesntTake(name, clean(v)));
    const why = spec.check?.({ args, opts, flags });
    if (why) return bad(why);
  }
  return { ok: true, spec, path, args, opts, flags, help, version, ...(answers !== undefined ? { answers } : {}) };
}
