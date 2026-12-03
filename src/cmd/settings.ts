// taskbox settings show, apply, repo and withdraw (settings/op.ts). apply and withdraw are signed; settings repo is an admin's at the box, or signed while none is named.
import type { BoxCtx, CommandSpec, Outcome } from "../command.ts";
import { settings as settingsText } from "../copy/index.ts";

const SHA = (v: string) => /^[0-9a-f]{40}$/.test(v);
const REPO = (v: string) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(v);
const clean = (v: unknown, n = 100) => {
  const t = (typeof v === "string" ? v : JSON.stringify(v) ?? "").replace(/[^\x20-\x7e]/g, " ");
  return t.length <= n ? t : `${t.slice(0, n - 3)}...`;
};
const owners = (c: BoxCtx, what: string): Outcome => {
  const line = settingsText.settingsNeedsSignature(what);
  c.say(line);
  return { exit: 1, error: { code: "denied", message: line, fix: null, who: "from-away" } };
};

async function show(c: BoxCtx): Promise<Outcome> {
  const { rootStateOf } = await import("../core/paths.ts");
  const { readInForce, readState, settingsFiles } = await import("../settings/inforce.ts");
  const { settingsOf } = await import("../cmdkit.ts");
  const root = c.deps.rootUid ?? 0;
  const f = settingsFiles(rootStateOf(c.own).dir);
  const st = readState(f, root);
  const inf = readInForce(f, root);
  const s = st.kind === "ok" ? st.value : undefined;
  const cfg = await settingsOf(c);
  const pending = c.opts.pending === true;
  const result: Record<string, unknown> = { commit: inf.kind === "ok" ? inf.value.sha : null, repo: s?.repo ?? null, readAt: s?.head ? new Date(s.head.readAt).toISOString() : null, held: inf.kind === "ok" ? inf.value.held : [], waiting: s?.waiting ? { commit: s.waiting.sha, op: s.waiting.op, phase: s.waiting.phase, changes: s.waiting.changes.map((x) => ({ path: x.path, tier: x.tier, words: x.words })) } : null, problem: s?.problem?.why ?? null };
  if (inf.kind !== "ok") c.say(s?.repo ? settingsText.settingsNoCommitInForce(s.repo) : settingsText.settingsNoRepo);
  else c.say(settingsText.settingsCommitInForce(inf.value.sha.slice(0, 12), s?.repo ? settingsText.settingsCommitOfRepo(s.repo) : "", s?.head ? settingsText.settingsCommitRead(new Date(s.head.readAt).toISOString().slice(0, 16).replace("T", " ")) : ""));
  if (s?.problem) c.say(settingsText.settingsCommitNotUsed(s.problem.sha ? settingsText.settingsCommitNotUsedSha(s.problem.sha.slice(0, 12)) : "", clean(s.problem.why, 200)));
  if (s?.waiting) {
    const wt = s.waiting;
    c.say(settingsText.settingsWaiting(wt.sha.slice(0, 12), wt.phase === "needs-confirm" ? settingsText.settingsWaitsForConfirm : settingsText.settingsWaitsForApply, wt.op));
    for (const x of wt.changes) c.say(`  ${x.tier === 1 ? settingsText.settingsFirstTier : settingsText.settingsSecondTier}: ${x.words}`);
    c.say(wt.phase === "needs-confirm" ? settingsText.settingsNextConfirm : settingsText.settingsNextApply(wt.sha));
  } else if (pending) c.say(settingsText.settingsNothingWaits);
  if (!pending && cfg) {
    const origin = (k: string) => (cfg.boxKeys?.includes(k) ? "box.json" : inf.kind === "ok" && inf.value.overlayKeys.includes(k) ? settingsText.settingsOriginOverlay : inf.kind === "ok" ? settingsText.settingsOriginRepo : settingsText.settingsOriginInstall);
    const keys = Object.keys(cfg).filter((k) => !["kind", "base", "boxKeys", "boxProblem", "boxIgnored", "settingsIn", "$comment"].includes(k)).sort();
    const held = new Set(inf.kind === "ok" ? inf.value.held.map((p) => p.split(".")[0]!) : []);
    for (const k of keys) c.say(`  ${k}: ${clean((cfg as unknown as Record<string, unknown>)[k], 70)}${c.opts.origin === true ? settingsText.settingsOrigin(origin(k), held.has(k) ? settingsText.settingsPartHeldBack : "") : ""}`);
    result.settings = Object.fromEntries(keys.map((k) => [k, (cfg as unknown as Record<string, unknown>)[k]]));
    if (c.opts.origin === true) result.origin = Object.fromEntries(keys.map((k) => [k, origin(k)]));
  }
  return { exit: 0, result, did: settingsText.settingsRead, ...(s?.waiting ? { next: s.waiting.phase === "needs-confirm" ? settingsText.settingsNextConfirmCommand : settingsText.settingsNextApplyCommand } : {}) };
}

async function repo(c: BoxCtx): Promise<Outcome> {
    // An admin's run comes through sudo (cli.ts); a signed one never reaches here.
  if (c.uid !== (c.ops.rootUid ?? 0) || !c.env.SUDO_USER) {
    const line = settingsText.settingsRepoNeedsAdmin;
    c.say(line);
    return { exit: 1, error: { code: "denied", message: line, fix: null, who: "at-the-box" } };
  }
  const { overSsh } = await import("../cmdkit.ts");
  if (await overSsh(c)) {
    const line = settingsText.settingsRepoNeedsAdminOrController;
    c.say(line);
    return { exit: 1, error: { code: "refused-over-ssh", message: line, fix: null, who: "at-the-box" } };
  }
  const { rootStateOf } = await import("../core/paths.ts");
  const { eventLog } = await import("../core/events.ts");
  const { nameRepo } = await import("../handlers/settings.ts");
  const root = c.ops.rootUid ?? 0;
  const state = rootStateOf(c.own);
  const events = eventLog("guard", { dir: state.events, owner: root }, c.ops.sys);
  const r = await nameRepo({ sys: c.ops.sys, p: c.own, state, rootUid: root, chown: c.chown, events, log: () => {} }, c.args[0]!, settingsText.confirmAdminWho);
  c.say(r.said);
  return r.ok ? { exit: 0, changed: true, did: settingsText.settingsRepoNamed, next: settingsText.settingsNextShow } : { exit: 1, error: { code: r.code, message: r.said, fix: null, who: "at-the-box" } };
}

export const commands: CommandSpec[] = [
  {
    path: ["settings", "show"],
    summary: settingsText.settingsShowSummary,
    who: ["anyone"],
    flags: ["json"],
    options: [{ name: "--pending" }, { name: "--origin" }],
    shell: true,
    run: show,
  },
  {
    path: ["settings", "apply"],
    summary: settingsText.settingsApplySummary,
    who: ["owner"],
    flags: ["json", "signed"],
    args: { name: settingsText.valueCommit, min: 1, max: 1, check: SHA },
    shell: true,
    run: async (c) => owners(c, "settings apply"),
  },
  {
    path: ["settings", "repo"],
    summary: settingsText.settingsRepoSummary,
    who: ["admin", "owner"],
    flags: ["json", "signed"],
    args: { name: "ORG/REPO", min: 1, max: 1, check: REPO },
    shell: true,
    run: repo,
  },
  {
    path: ["withdraw"],
    summary: settingsText.settingsCancelSummary,
    who: ["owner"],
    flags: ["json", "signed"],
    args: { name: settingsText.valueId, min: 1, max: 1, check: (v) => /^pc_[0-9A-HJKMNP-TV-Z]{26}$/.test(v) },
    shell: true,
    run: async (c) => owners(c, "withdraw"),
  },
];
