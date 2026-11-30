// Every box command on the controller: parsed by the box's own registry, sent over ssh as the
// pairing's agent account with --json in the version hello agreed, and read by the shared schema.
// Text prints the envelope's lines; --json prints a rebuilt envelope in ASCII.
import { type CommandSpec, EXIT, type Parsed, parse, usage } from "../command.ts";
import { POLL_MS, POLLS } from "../core/asker.ts";
import { cleanLine, type Envelope, envelope, resultOf } from "../envelope.ts";
import { registry } from "../registry.ts";
import { argsOf, signedWord, type Statement, statementFor, statementText } from "../core/statement.ts";
import { NONCE } from "../core/nonces.ts";
import { handlersFrom } from "../core/dispatch.ts";
import { handlerFiles } from "../handlers/index.ts";
import { renamed } from "../renames.ts";
import { commandFor } from "../shell.ts";
import { readEnvelopes } from "../schema.ts";
import { type BoxPolicy, policyBlock, policyEntries, policyOfAnswer, policyText } from "../policy.ts";
import type { BoxStatus } from "./commands.ts";
import { NAME, type Paired, readConfig } from "./home.ts";
import { ask as boxAsk, chooseBoxes, configOrStop, connectBox, type Connected, type Deps, isStop, linesFor, type Stop, sshDeps, sshStop, tailnetOrStop } from "./reach.ts";
import { readAnswer } from "./schema.ts";
import { boxChecksBody, footer, header, jobsBody, logBody, nextFor, nowLine, statusBody } from "./screens.ts";
import { keySigner } from "./signer.ts";
import { boxCall, remoteLine, sendable } from "./ssh.ts";
import { dirname } from "node:path";
import { CLAIM_ACTIONS, CLAIMS_SUBJECT, claimFor, claimKept, fingerprint, nextProof, proofWord, signRequest } from "../workspace/claim.ts";
import { controllerStatus as statusFile, save } from "./statusline.ts";
import { saveFrame, screenWords } from "./screenframe.ts";

export const ANSWER_MS = 90_000;
// A signed line waits as long as the box's asker waits for the guard (core/asker.ts POLLS), and more.
export const SIGNED_MS = POLLS * POLL_MS + 30_000;
export const WATCH_MS = 3_000;

export interface Shown {
  lines: string[];
  json: string[];
  exit: number;
}

export function cutBox(argv: readonly string[]): { sel?: string; rest: string[] } | { no: string } {
  const rest: string[] = [];
  let sel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const v = a === "--box" ? argv[++i] : a.startsWith("--box=") ? a.slice(6) : undefined;
    if (v === undefined && a !== "--box") {
      rest.push(a);
      continue;
    }
    if (sel !== undefined) return { no: "--box is given twice." };
    if (v === undefined || !NAME.test(v)) return { no: "--box takes a paired box's name, such as --box taskbox-1, or all." };
    sel = v;
  }
  return { sel, rest };
}

export const reads = (s: CommandSpec) => s.who.includes("anyone");
const lower = (name: string) => name.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 63) || "box";

// JSON with every character outside printable ASCII escaped, so no C1, bidi or other control
// character from a box reaches the terminal or a reader.
export const asciiJson = (v: unknown) => JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// A value from a box's result, kept to plain JSON: keys in a strict shape, bounded depth and sizes.
function plain(v: unknown, depth = 0): unknown {
  if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return v;
  if (typeof v === "string") return v.slice(0, 4096);
  if (depth >= 8) return undefined;
  if (Array.isArray(v)) return v.slice(0, 1000).map((x) => plain(x, depth + 1)).filter((x) => x !== undefined);
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 200)) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(k)) continue;
      const y = plain(x, depth + 1);
      if (y !== undefined) out[k] = y;
    }
    return out;
  }
  return undefined;
}

// The envelope again, with only the fields the schema knows.
export function rebuilt(e: Envelope): string {
  return asciiJson({
    answers: e.answers,
    command: e.command,
    box: e.box ? { name: e.box.name, installId: e.box.installId, release: e.box.release } : null,
    at: e.at,
    ok: e.ok,
    exit: e.exit,
    changed: e.changed,
    op: e.op ? { id: e.op.id, state: e.op.state } : null,
    result: e.result === null ? null : plain(e.result),
    lines: e.lines.map(cleanLine),
    error: e.error ? { code: e.error.code, message: cleanLine(e.error.message), fix: e.error.fix === null ? null : cleanLine(e.error.fix), who: e.error.who, ...(e.error.replacement ? { replacement: cleanLine(e.error.replacement) } : {}) } : null,
    next: e.next.map(cleanLine),
    final: e.final,
  });
}

type ErrorFields = { code: "usage" | "unreachable" | "refused-over-ssh" | "renamed"; message: string; fix: string | null; who: "from-away" | "at-the-box" | null; replacement?: string };
function ownEnvelope(d: Deps, command: string, box: Paired | null, exit: number, lines: string[], error: ErrorFields): string {
  return asciiJson(envelope({ command, box: box ? { name: lower(box.name), installId: box.installId, release: null } : null, at: d.now(), exit, lines, error }));
}
const refusal = (d: Deps, json: boolean, command: string, exit: number, lines: string[], error: ErrorFields): Shown => ({ lines, json: json ? [ownEnvelope(d, command, null, exit, lines, error)] : [], exit });

// signed: the owner's command, which the controller signs with the approver key before it is sent.
// stream: -w on a command the box streams: its JSON Lines are read as they come, not drawn again.
export type Asked = { spec: CommandSpec; parsed: Extract<Parsed, { ok: true }>; sel?: string; words: string[]; json: boolean; watch: boolean; signed: boolean; stream: boolean } | { shown: Shown };
export type Ask = Exclude<Asked, { shown: Shown }>;

// The line the box gets, in the version hello agreed. The agent's own verbs go as typed.
export const lineFor = (spec: CommandSpec, words: string[], version: number): string => remoteLine(spec.raw ? words : [...words, "--json", "--answers", String(version)]);

export function readLine(d: Deps, argv: readonly string[], specs: readonly CommandSpec[] = registry()): Asked {
  const json = argv.includes("--json");
  const cut = cutBox(argv);
  if ("no" in cut) return { shown: refusal(d, json, "error", EXIT.usage, [cut.no], { code: "usage", message: cut.no, fix: null, who: null }) };
  const old = renamed(cut.rest);
  if (old) return { shown: refusal(d, json, "error", EXIT.usage, [old.line], { code: "renamed", message: old.line, fix: `taskbox ${old.replacement}`, who: null, replacement: old.replacement }) };
  const p = parse(specs, cut.rest);
  if (!p.ok) {
    const lines = [p.line, p.usage ?? "Type taskbox help for the commands."];
    return { shown: refusal(d, json, p.path ? p.path.join(".") : "error", EXIT.usage, lines, { code: "usage", message: p.line, fix: p.usage ?? null, who: null }) };
  }
  const spec = p.spec;
  const name = `taskbox ${spec.path.join(" ")}`;
  if (p.help) return { shown: { lines: [spec.summary, usage(spec), "On the controller it takes --box NAME too."], json: [], exit: EXIT.ok } };
  // The controller draws a watched view again itself, so -w never reaches the box, and --json is added
  // in the version agreed. The agent's own verbs go word for word.
  const words = screenWords(spec, p.args, spec.raw ? cut.rest : cut.rest.filter((w) => w !== "--json" && w !== "-w" && w !== "--watch"));
  const atBox = (line: string): Asked => ({ shown: refusal(d, json, spec.path.join("."), EXIT.failed, [line], { code: "refused-over-ssh", message: line, fix: null, who: "at-the-box" }) });
  if (!spec.shell || (spec.internal && spec.path[0] !== "hello")) return atBox(`${name} runs at the box: the box's agent account doesn't run it.`);
  if (cut.sel === "all" && !reads(spec)) {
    const l = `--box all is for commands that read. Name one box for ${name}.`;
    return { shown: refusal(d, json, spec.path.join("."), EXIT.usage, [l], { code: "usage", message: l, fix: null, who: null }) };
  }
  if (spec.path.join(" ") === "policy show" && typeof p.opts.owner !== "string") {
    const l = "taskbox policy show on the controller needs --owner with your Tailscale login: each box's rules are checked against it.";
    return { shown: refusal(d, json, "policy.show", EXIT.usage, [l], { code: "usage", message: l, fix: null, who: null }) };
  }
  let line: string | undefined;
  try {
    line = lineFor(spec, words, 4);
  } catch {}
  if (line === undefined || !sendable(line)) {
    if (!spec.raw) return atBox(`${name} answers only as text the controller can't read yet. Type it at the box.`);
    // The agent's verbs: the box's own parser says what is wrong with the words.
    const why = line === undefined ? "Those words have characters the box's shell doesn't take." : (commandFor(line) as { no?: string }).no ?? "The box's shell doesn't take those words.";
    return { shown: refusal(d, json, spec.path.join("."), EXIT.usage, [cleanLine(why)], { code: "usage", message: cleanLine(why), fix: null, who: null }) };
  }
  // workspace request is the agent's, unsigned, unless it is the owner's own Whole: no --as.
  const ownRequest = spec.path.join(" ") === "workspace request";
  const signed = !spec.raw && (spec.flags ?? []).includes("signed") && spec.who.includes("owner") && p.flags.signed === undefined && (!ownRequest || p.opts.as === undefined);
  // The box streams logs -f and op show -w. status -w the controller draws again itself, so every box answers it.
  const stream = !spec.raw && spec.streams === true && (p.flags.follow === true || (p.flags.watch === true && spec.path[0] !== "status"));
  if (stream && cut.sel === "all") {
    const l = `${name} ${p.flags.follow ? "-f" : "-w"} follows one box. Name it with --box.`;
    return { shown: refusal(d, json, spec.path.join("."), EXIT.usage, [l], { code: "usage", message: l, fix: null, who: null }) };
  }
  return { spec, parsed: p, sel: cut.sel, words: stream && p.flags.watch ? [...words, "-w"] : words, json, watch: !spec.raw && p.flags.watch === true && !stream, signed, stream };
}

export type One = { box: Paired; stop?: Stop; envelopes?: Envelope[]; raw?: string[]; exit: number };

// v2.6.1 (N-1) answers only its five reads, as version 3 answers. The controller draws their lines
// and wraps each in an envelope of its own making, so the rest reads one shape.
async function oldBox(d: Deps, c: Connected, a: Ask): Promise<One> {
  const L = linesFor(3);
  const on = { installId: c.box.installId, version: 3 };
  const n = typeof a.parsed.flags.tail === "string" ? Math.min(Number(a.parsed.flags.tail), 1000) : 20;
  const key = a.spec.path.join(" ");
  const back = (s: Stop): One => ({ box: c.box, stop: s, exit: EXIT.failed });
  const wrap = (v3: object, lines: string[], exit = 0): One => ({ box: c.box, envelopes: [envelope({ command: a.spec.path.join("."), box: { name: lower(c.box.name), installId: c.box.installId, release: null }, at: d.now(), exit, result: resultOf(v3 as Record<string, unknown>), lines })], exit });
  if (key === "status") {
    const s = await boxAsk(d, c.target, c.box.name, "status", L.status, ANSWER_MS, on);
    return isStop(s) ? back(s) : wrap(s, [...statusBody(s, d.version), ...footer(nowLine(s), "Read the box's status.", nextFor(s))]);
  }
  if (key === "job list") {
    const j = await boxAsk(d, c.target, c.box.name, "jobs", L.jobs(n), ANSWER_MS, on);
    return isStop(j) ? back(j) : wrap(j, jobsBody(j));
  }
  if (key === "logs") {
    const l = await boxAsk(d, c.target, c.box.name, "log", L.log, ANSWER_MS, on);
    return isStop(l) ? back(l) : wrap(l, logBody(l));
  }
  if (key === "check" && !a.parsed.opts.away) {
    const r = await boxAsk(d, c.target, c.box.name, "check", L.check, ANSWER_MS, on);
    return isStop(r) ? back(r) : wrap(r, boxChecksBody(r.checks), r.checks.some((x) => x.status === "FAIL") ? 1 : 0);
  }
  return back({ stop: `${c.box.name} runs ${c.hello.release ?? "an older taskbox"}, which has no taskbox ${a.spec.path.join(" ")}${a.parsed.opts.away ? " --away" : ""}.`, next: "Nothing to do: the box updates itself within a day." });
}

// The agent's claim key for a box lives here, on the controller, in the agents user's home: a
// request sends its public half and a proof by it over the box's claims nonce, and progress, end and
// connect a proof by it for that step (workspace/claim.ts). The box binds the workspace and its files
// to the key, so another agent can't end it or claim its files. Anything that goes wrong here stops
// the command: nothing goes to the box unbound.
const claimHome = (d: Pick<Deps, "home">) => dirname(dirname(dirname(d.home.dir)));
export async function withClaim(d: Pick<Deps, "home">, box: string, a: Pick<Ask, "spec" | "parsed" | "words">, now: number, nonce: () => Promise<string | Stop>): Promise<string[] | Stop> {
  const verb = a.spec.path.join(" ");
  const userHome = claimHome(d);
  const dir = lower(box);
  const no = (why: string): Stop => ({ stop: `The agent's claim key for ${box} can't be used here (${why}), so nothing was sent.`, next: "Check that the agents user's ~/.taskbox/claims folder is its own, at 700." });
  try {
    if (verb === "workspace request" && a.parsed.opts.claim === undefined && a.parsed.opts.proof === undefined && typeof a.parsed.opts.as === "string") {
      const k = claimFor(userHome, dir, a.parsed.opts.as);
      const n = await nonce();
      if (typeof n !== "string") return n;
      const size = typeof a.parsed.opts.size === "string" ? a.parsed.opts.size : "light";
      return [...a.words, "--claim", k.pub, "--proof", signRequest(k.pem, a.parsed.opts.as, size, n, now)];
    }
    const action = CLAIM_ACTIONS.find((x) => verb === `workspace ${x}`);
    if (action && a.parsed.opts.proof === undefined && a.parsed.flags.signed === undefined) {
      const id = a.parsed.args[0] ?? "";
      const p = nextProof(userHome, dir, action, id, now);
      if (p) return [...a.words, "--proof", proofWord(p)];
    }
  } catch (e) {
    return no(String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120));
  }
  return a.words;
}

// rule add with no --key names the agent's claim key kept on this controller, so the key is in the
// signed statement and on the Touch ID sheet, and the fingerprint is printed to compare at confirm.
export function withRuleKey(d: Pick<Deps, "home" | "out">, box: string, a: Ask): Ask {
  if (a.spec.path.join(" ") !== "workspace rule add" || a.parsed.opts.key !== undefined || typeof a.parsed.opts.agent !== "string") return a;
  const k = (() => {
    try {
      return claimKept(claimHome(d), lower(box), a.parsed.opts.agent as string);
    } catch {
      return undefined;
    }
  })();
  if (!k) return a;
  const fp = fingerprint(k.pub);
  d.out(`The rule names ${a.parsed.opts.agent}'s claim key ${fp}, kept on this controller. confirm at the box shows the same fingerprint; say no there if it differs.`);
  return { ...a, words: [...a.words, "--key", fp], parsed: { ...a.parsed, opts: { ...a.parsed.opts, key: fp } } };
}

// An envelope from a line, or the stop that says why not.
async function call(d: Deps, c: Connected, line: string, limitMs = ANSWER_MS): Promise<Envelope[] | (Stop & { timedOut?: boolean })> {
  let r: Awaited<ReturnType<typeof boxCall>>;
  try {
    r = await boxCall(sshDeps(d), c.target, line, limitMs);
  } catch {
    return { stop: `${c.box.name} can't be asked that over ssh.`, next: "Run it at the box." };
  }
  if (!r.ok) return { ...sshStop(c.box.name, r.why, limitMs), ...(r.why === "timeout" ? { timedOut: true } : {}) };
  const e = readEnvelopes(r.stdout, { installId: c.box.installId, stream: true });
  return e.ok ? e.envelopes : { stop: `${c.box.name}'s answer doesn't match what taskbox reads (${e.detail}), so the command stopped.`, next: "Update taskbox on this controller and on the box. If they match, agents look." };
}

// The owner's command, signed: the box's nonce for the handler's subject, the statement the box's own
// statement.ts makes, the approval signer, then the line with --signed. A nonce that moved on while
// the owner touched is fetched and signed again, once (spec 3.5).
async function signedOnBox(d: Deps, c: Connected, asked: Ask): Promise<One> {
  const a = withRuleKey(d, c.box.name, asked);
  const back = (s: Stop, exit: number = EXIT.failed): One => ({ box: c.box, stop: s, exit });
  const action = a.spec.path.join(".");
  const args = argsOf(a.parsed);
  const handler = handlersFrom(handlerFiles).signed.find((h) => h.action === action);
  const subject = handler?.subject(args);
  if (!subject) return back({ stop: `No box takes taskbox ${a.spec.path.join(" ")} signed in this release.`, next: "Nothing was signed." });
  const signer = d.signerFor ? d.signerFor(c.box, d.out) : keySigner({ run: d.run, home: d.home, uid: d.uid ?? -1, say: d.out });
  const v = c.hello.answers;
  for (let attempt = 0; attempt < 2; attempt++) {
    const n = await call(d, c, remoteLine(["nonce", subject, "--json", "--answers", String(v)]));
    if (isStop(n)) return back(n);
    const nonce = n.at(-1)?.result?.nonce;
    if (typeof nonce !== "string" || !NONCE.test(nonce)) return back({ stop: `${c.box.name} gave no nonce for ${subject}.`, next: "Type taskbox check at the box." });
    let st: Statement;
    try {
      st = statementFor({ box: c.box.installId, action, args, subject, nonce, now: d.now() });
    } catch {
      return back({ stop: "That command's words can't go in a statement the box reads.", next: "Nothing was signed." });
    }
    const sig = await signer(new TextEncoder().encode(statementText(st)));
    // A declined Touch ID is the owner's no: exit 4, as a denial.
    if (!sig.ok) return back({ stop: sig.why, next: "Nothing was sent." }, sig.reason === "declined" ? EXIT.denied : EXIT.failed);
    // The box's agent shell waits for the guard as long as a request can wait, so the call does too.
    // Once sent, a signature is never offered again for it: a call cut short says what to look at.
    const e = await call(d, c, lineFor(a.spec, [...a.words, "--signed", signedWord(st, sig.signature)], v), SIGNED_MS);
    if (isStop(e)) {
      if (!e.timedOut) return back(e);
      return back({ stop: `The signed taskbox ${a.spec.path.join(" ")} reached ${c.box.name}, which hasn't answered yet. It may still apply, so don't sign it again.`, next: `taskbox op list --box ${c.box.name} shows it.` }, EXIT.timeout);
    }
    if (attempt === 0 && e.at(-1)?.error?.code === "stale-state") {
      d.out("Another signed request reached the box first, so its nonce moved on. Signing once more.");
      continue;
    }
    // An op it started is followed here, unless --detach asked otherwise: the drain or stop carries on
    // at the box whatever this controller does.
    const op = e.at(-1)?.result?.op;
    if (typeof op === "string" && /^op_[0-9A-HJKMNP-TV-Z]{26}$/.test(op) && !a.parsed.flags.detach && (a.spec.flags ?? []).includes("detach")) return follow(d, c, a, op, e);
    return { box: c.box, envelopes: e, exit: e.at(-1)!.exit };
  }
  return back({ stop: "The box's nonce moved on twice.", next: "Try again in a moment." });
}

// An op's progress, read every few seconds with op show, each new line said once, until it ends or
// the command's --timeout runs out (exit 3; the op carries on).
// A stream from the box: each envelope line read as it comes by the shared schema and handed to each,
// until the one marked final. No time limit: the box ends it, at its --timeout or the op's end, and
// Ctrl-C here stops the watching only.
async function streamCall(d: Deps, c: Connected, line: string, each: (e: Envelope) => void): Promise<{ exit: number } | Stop> {
  let last: Envelope | undefined;
  let bad: string | undefined;
  let r: Awaited<ReturnType<typeof boxCall>>;
  try {
    r = await boxCall(sshDeps(d), c.target, line, 0, 2_000_000, (l) => {
      if (bad || !l.trim() || last?.final) return;
      const e = readEnvelopes(`${l}\n`, { installId: c.box.installId, stream: true, partial: true });
      if (!e.ok) return void (bad = e.detail);
      last = e.envelopes[0]!;
      each(last);
    });
  } catch {
    return { stop: `${c.box.name} can't be asked that over ssh.`, next: "Run it at the box." };
  }
  if (!r.ok) return sshStop(c.box.name, r.why, 0);
  if (bad) return { stop: `${c.box.name}'s stream stopped with an answer taskbox doesn't read (${bad}).`, next: "Update taskbox on this controller and on the box." };
  if (!last?.final) return { stop: `${c.box.name}'s stream ended before its last line.`, next: "Type it again." };
  return { exit: last.exit };
}

// How a stream shows: each envelope rebuilt with --json, else each line the first time it is seen.
function shower(d: Deps, json: boolean) {
  const shown = new Set<string>();
  return (e: Envelope) => {
    if (json) return d.out(rebuilt(e));
    for (const l of e.lines.map(cleanLine)) if (!shown.has(l)) (shown.add(l), d.out(l));
  };
}

// An op a signed drain or stop started, followed by the box's own op show -w as a stream, with the
// command's --timeout (exit 3 when it runs out; the op carries on).
async function follow(d: Deps, c: Connected, a: Ask, op: string, started: Envelope[]): Promise<One> {
  const show = shower(d, a.json);
  show(started.at(-1)!);
  if (!a.json) d.out(`Following ${op}. Ctrl-C stops following; the box carries on. taskbox op show ${op} -w --box ${c.box.name} follows it again.`);
  const timeout = typeof a.parsed.flags.timeout === "string" ? ["--timeout", a.parsed.flags.timeout] : [];
  const r = await streamCall(d, c, remoteLine(["op", "show", op, "-w", ...timeout, "--json", "--answers", String(c.hello.answers)]), show);
  if (isStop(r)) return { box: c.box, stop: { stop: `${r.stop} ${op} carries on at the box.`, next: `taskbox op show ${op} -w --box ${c.box.name}` }, exit: EXIT.timeout };
  return { box: c.box, envelopes: [], exit: r.exit };
}

async function onBox(d: Deps, c: Connected, a: Ask): Promise<One> {
  if (c.hello.answers === 3) return oldBox(d, c, a);
  if (a.stream) {
    const r = await streamCall(d, c, lineFor(a.spec, a.words, c.hello.answers), shower(d, a.json));
    return isStop(r) ? { box: c.box, stop: r, exit: EXIT.failed } : { box: c.box, envelopes: [], exit: r.exit };
  }
  if (a.signed) return signedOnBox(d, c, a);
  const name = c.box.name;
  const nonce = async (): Promise<string | Stop> => {
    const n = await call(d, c, remoteLine(["nonce", CLAIMS_SUBJECT, "--json", "--answers", String(c.hello.answers)]));
    if (isStop(n)) return n;
    const v = n.at(-1)?.result?.nonce;
    return typeof v === "string" && NONCE.test(v) ? v : { stop: `${name} gave no nonce for the claim key's proof.`, next: "Type taskbox check at the box." };
  };
  let r: Awaited<ReturnType<typeof boxCall>> | undefined;
  // A request whose nonce moved on (another request applied first) is signed again, once.
  for (let i = 0; i < 2; i++) {
    const words = await withClaim(d, name, a, d.now(), nonce);
    if (isStop(words)) return { box: c.box, stop: words, exit: EXIT.failed };
    try {
      r = await boxCall(sshDeps(d), c.target, lineFor(a.spec, words, c.hello.answers), ANSWER_MS);
    } catch {
      return { box: c.box, stop: { stop: `${name} can't be asked taskbox ${a.spec.path.join(" ")} over ssh.`, next: "Run it at the box." }, exit: EXIT.failed };
    }
    if (!r.ok || a.spec.path.join(" ") !== "workspace request" || !r.stdout.includes('"stale-state"')) break;
  }
  if (!r) return { box: c.box, stop: { stop: `${name} wasn't asked.`, next: "Try again." }, exit: EXIT.failed };
  if (!r.ok) return { box: c.box, stop: sshStop(name, r.why, ANSWER_MS), exit: EXIT.failed };
  // The agent's own verbs answer in their own shape: their lines, cleaned, and the box's exit.
  if (a.spec.raw) return { box: c.box, raw: r.stdout.split("\n").filter((l) => l !== "").slice(0, 1000).map(cleanLine), exit: r.code };
  const e = readEnvelopes(r.stdout, { installId: c.box.installId, stream: true });
  if (!e.ok) return { box: c.box, stop: { stop: `${name}'s answer doesn't match what taskbox reads (${e.detail}), so the command stopped.`, next: "Update taskbox on this controller and on the box. If they match, agents look." }, exit: EXIT.failed };
  // The owner's own Whole: Screen Sharing over Tailscale, to the account the box names.
  const last = e.envelopes.at(-1)!;
  // A screen's frame: saved here as a file, and its path said in place of the data.
  const frame = saveFrame(a.spec, claimHome(d), name, a.parsed.args[0] ?? "", last);
  if (frame && "why" in frame) return { box: c.box, stop: { stop: frame.why, next: "Ask for another frame." }, exit: EXIT.failed };
  if (frame) last.lines = [...last.lines, `Saved the frame at ${frame.path}, ${frame.width} by ${frame.height}. Its pixels are the points move and click take.`];
  const r0 = last.result as Record<string, unknown> | undefined;
  if (a.spec.path.join(" ") === "workspace connect" && a.parsed.opts.screen === true && last.exit === 0 && r0?.screen === true && typeof r0.user === "string" && /^[a-z_][a-z0-9_.-]{0,31}$/.test(r0.user) && /^[0-9a-f.:]{3,45}$/i.test(c.target.address)) {
    await d.run(["/usr/bin/open", `vnc://${r0.user}@${c.target.address.includes(":") ? `[${c.target.address}]` : c.target.address}`], { limitMs: 10_000, maxBytes: 4096 }).catch(() => undefined);
  }
  return { box: c.box, envelopes: e.envelopes, exit: last.exit };
}

export function show(d: Deps, a: Ask, list: One[]): Shown {
  const command = a.spec.path.join(".");
  const lines: string[] = [];
  const json: string[] = [];
  const many = list.length > 1;
  for (const o of list) {
    const body: string[] = [];
    for (const e of o.envelopes ?? []) {
      body.push(...e.lines.map(cleanLine));
      json.push(rebuilt(e));
    }
    if (o.raw) {
      body.push(...o.raw);
      if (a.json) json.push(...o.raw);
    }
    if (o.stop) {
      body.push(o.stop.stop, `Next: ${o.stop.next}`);
      json.push(ownEnvelope(d, command, o.box, EXIT.failed, [o.stop.stop], { code: "unreachable", message: o.stop.stop, fix: o.stop.next, who: "from-away" }));
    }
    if (many) lines.push(`${o.box.name}:`, ...body.map((l) => `  ${l}`), "");
    else lines.push(...body);
  }
  const exit = list.length === 1 ? list[0]!.exit : list.every((o) => o.exit === 0) ? 0 : EXIT.failed;
  return { lines: many ? lines.slice(0, -1) : lines, json, exit };
}

// What each status read said, for the status line.
function keep(d: Deps, list: One[]): void {
  const each: BoxStatus[] = list.map((o) => {
    const e = o.envelopes?.at(-1);
    const s = e ? readAnswer("status", JSON.stringify(e), o.box.installId, 4) : undefined;
    return s?.ok ? { box: o.box, status: s.answer, at: d.now() } : { box: o.box, stop: o.stop ?? { stop: "Its status couldn't be read.", next: "Type taskbox status." }, at: d.now() };
  });
  const r = readConfig(d.home);
  if (r.ok) save(d.home, statusFile(each), r.config.boxes.map((b) => b.node));
}

// Every box chosen, at once, each with its own checks and time limit; or the stop before any box.
// done: a stop that a later round can't change (no config, no box by that name).
export async function answers(d: Deps, a: Ask): Promise<One[] | (Stop & { done?: boolean })> {
  const cfg = configOrStop(d);
  if (isStop(cfg)) return { ...cfg, done: true };
  const chosen = chooseBoxes(cfg.config, a.sel, false);
  if (isStop(chosen)) return { ...chosen, done: true };
  // This Mac's own Tailscale first: no ssh is tried while it is off.
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return ts;
  const list = await Promise.all(
    chosen.map(async (box): Promise<One> => {
      const c = await connectBox(d, box, ts.state);
      return isStop(c) ? { box, stop: c, exit: EXIT.failed } : onBox(d, c, a);
    }),
  );
  if (a.spec.path.join(" ") === "status") keep(d, list);
  return list;
}

// taskbox policy show on the controller: never a box's own lines. Each box's --json result is read
// through policyOfAnswer, with the install ID this controller paired and the owner's login typed
// here, so a box's rules reach only its own tag, from people, never root. The text to paste is
// made here from those results: policyBlock for several boxes, the entries or --whole for one.
export function policyShown(d: Deps, a: Ask, list: One[], owner: string): Shown {
  const good: BoxPolicy[] = [];
  const bad: string[] = [];
  for (const o of list) {
    const e = o.envelopes?.at(-1);
    if (o.stop) bad.push(`${o.box.name}: ${o.stop.stop}`);
    else if (!e || !e.ok || !e.result) bad.push(`${o.box.name}: it gave no policy taskbox reads${e?.error ? ` (${cleanLine(e.error.message).slice(0, 160)})` : ""}.`);
    else {
      const r = policyOfAnswer(e.result, o.box.installId, owner);
      if (typeof r === "string") bad.push(`${o.box.name}: its policy was refused: ${r}. None of its lines are shown. Check the box at its screen.`);
      else good.push(r);
    }
  }
  let text: string | undefined;
  if (good.length && !bad.length) {
    if (list.length === 1) text = a.parsed.opts.whole === true ? policyText(good[0]!.policy) : policyEntries(good[0]!.policy);
    else {
      const b = policyBlock(good);
      if ("refused" in b) bad.push(...b.refused);
      else text = b.text;
    }
  }
  const lines = [...bad, ...(text !== undefined ? [list.length === 1 && a.parsed.opts.whole === true ? "The tailnet policy file, made on this controller from the box's checked answer:" : "The tailnet policy's entries, made on this controller from each box's checked answer. Add each one to your policy file in the admin console. Keep what the file already has.", "", ...text.replace(/\n$/, "").split("\n")] : ["Nothing to paste: every box's policy must be read and checked first."])];
  const exit = text !== undefined ? EXIT.ok : EXIT.failed;
  return { lines, json: a.json ? [asciiJson(envelope({ command: "policy.show", box: null, at: d.now(), exit, lines, result: text !== undefined ? { text } : null }))] : [], exit };
}

async function round(d: Deps, a: Ask): Promise<Shown & { done?: boolean }> {
  const list = await answers(d, a);
  if (!isStop(list) && a.spec.path.join(" ") === "policy show") return policyShown(d, a, list, String(a.parsed.opts.owner));
  if (!isStop(list)) return show(d, a, list);
  const json = a.json ? [ownEnvelope(d, a.spec.path.join("."), null, EXIT.failed, [list.stop], { code: "unreachable", message: list.stop, fix: list.next, who: "from-away" })] : [];
  return { lines: [header(null, d.version), list.stop, ...footer("Not reached.", "Nothing changed.", list.next)], json, exit: EXIT.failed, done: list.done };
}

export interface ForwardIo {
  out: (line: string) => void;
  draw: (lines: string[]) => void;
  rounds?: number;
}

export async function forward(d: Deps, argv: readonly string[], io: ForwardIo): Promise<number> {
  const a = readLine(d, argv);
  if ("shown" in a) {
    for (const l of a.shown.json.length ? a.shown.json : a.shown.lines) io.out(l);
    return a.shown.exit;
  }
  // --force on a signed command cuts the graceful path short: the owner types yes here first, since
  // the box takes the signature as the answer. -y answers it, as at the box.
  if (a.signed && a.parsed.flags.force && !a.parsed.flags.yes && (a.spec.flags ?? []).includes("yes")) {
    if (!d.tty) {
      const l = `taskbox ${a.spec.path.join(" ")} --force asks for a typed yes, and there is no terminal here. Add --yes to answer it.`;
      io.out(l);
      return EXIT.usage;
    }
    if ((await d.ask(`taskbox ${a.spec.path.join(" ")} --force ends running jobs. Type yes to go on: `)).trim() !== "yes") {
      io.out("Nothing was signed.");
      return EXIT.failed;
    }
  }
  if (a.watch) {
    let last = 0;
    for (let i = 0; i < (io.rounds ?? Infinity); i++) {
      if (i > 0) await d.sleep(WATCH_MS);
      const s = await round(d, a);
      last = s.exit;
      // Nothing to watch: say why once, and stop.
      if (s.done) {
        for (const l of s.lines) io.out(l);
        return s.exit;
      }
      io.draw([...s.lines, "", "Ctrl-C stops watching; the box carries on."]);
    }
    return last;
  }
  const s = await round(d, a);
  for (const l of a.json ? s.json : s.lines) io.out(l);
  return s.exit;
}

// The paired boxes a key flow runs on, each as a BoxLink (keys.ts): its own command line, sent with
// --json in the version hello agreed, and its last envelope back. undefined when it can't be reached.
export async function linksFor(d: Deps, sel: string | undefined, all: boolean): Promise<import("./keys.ts").BoxLink[] | Stop> {
  const cfg = configOrStop(d);
  if (isStop(cfg)) return cfg;
  const chosen = chooseBoxes(cfg.config, sel, all);
  if (isStop(chosen)) return chosen;
  const ts = await tailnetOrStop(d);
  if (isStop(ts)) return ts;
  return chosen.map((box) => {
    let c: Connected | Stop | undefined;
    return {
      name: box.name,
      installId: box.installId,
      paired: box,
      async run(words: string[]) {
        c ??= await connectBox(d, box, ts.state);
        if (isStop(c)) return undefined;
        const signed = words.includes("--signed");
        const e = await call(d, c, remoteLine([...words.filter((w) => w !== "--json"), "--json", "--answers", String(c.hello.answers)]), signed ? SIGNED_MS : ANSWER_MS);
        if (isStop(e)) return undefined;
        const last = e.at(-1);
        return last ? { exit: last.exit, result: last.result, error: last.error, lines: last.lines } : undefined;
      },
    };
  });
}
