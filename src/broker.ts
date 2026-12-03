// The GitHub key keeper (local.taskbox.broker, as _taskboxgh): the only reader of both Apps' keys. It
// answers a closed set of asks over run/broker.sock (the service account and root) and
// guard/broker.sock (root), and never returns a key, a JWT, or a token wider than the ask.
import { github } from "./copy/index.ts";
import { appendFileSync, chmodSync, lstatSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { type Clock, realClock } from "./clock.ts";
import type { AppRole } from "./connect.ts";
import type { Config } from "./config.ts";
import { AppClient, bodyOf, orgRunnersOf, type RunnerGroup, runnerGroupsOf, revokeToken, type TokenAsk, tokenCall, tokenRepos } from "./github.ts";
import { GitHub, type GroupRunner, type Head } from "./github.ts";
import { CLOCK_LIMIT_S, clockOffsetS, GitHubError } from "./ghfail.ts";
import { readHeldKey } from "./keys.ts";
import type { Log } from "./log.ts";
import { runnerAppId } from "./settings/connect.ts";
import { servedRepos, sourceOf } from "./settings/scheduling.ts";
import type { Sys } from "./sys.ts";
import { boxLabels } from "./settings/kinds.ts";

export const ASK_MAX = 4096;
export const ANSWER_MAX = 2 * 1024 * 1024;
export const ASK_MS = 30_000;

export const ASKS = ["source-token", "jit-config", "group-state", "remove-runner", "org-runners", "group-workflows", "settings-files", "runner-repos", "settings-rules"] as const;
export type AskName = (typeof ASKS)[number];
export const GUARD_ONLY: ReadonlySet<AskName> = new Set(["org-runners", "group-workflows", "settings-files", "runner-repos", "settings-rules"]);
// The most of each ask an hour, so a stolen service account can't mint runners without end.
export const PER_HOUR: Partial<Record<AskName, number>> = { "jit-config": 120, "remove-runner": 240, "source-token": 240 };

export type Ask = { ask: AskName } & Record<string, unknown>;
export type Answer = ({ ok: true } & Record<string, unknown>) | { ok: false; why: string; class: FailClass };
export type FailClass = "key" | "clock" | "gone" | "refused" | "rate" | "timeout" | "network" | "server" | "ask";

export interface BrokerDeps {
  sys: Pick<Sys, "fetch" | "timeout" | "now" | "after" | "every">;
  log: Pick<Log, "secret" | "write">;
  settings(): Config;
  keysDir: string;
  ownerUid: number; // _taskboxgh's uid: the uid each key file must belong to
  box?(): Record<string, unknown> | undefined;
}

const no = (why: string, c: FailClass = "ask"): Answer => ({ ok: false, why, class: c });
const classOf = (status: number): FailClass => (status === 401 ? "key" : status === 404 ? "gone" : status === 429 ? "rate" : status >= 500 ? "server" : status === 0 ? "network" : "refused");
const failed = (what: string, status: number): Answer => no(github.keeperGithubAnswered(status || "nothing", what), classOf(status));
// A 401 with GitHub's clock far from the box's is the clock's, never the key's.
const failedRes = (d: BrokerDeps, what: string, r: Response): Answer => {
  const off = r.status === 401 ? clockOffsetS(r, d.sys.now()) : null;
  return off !== null && Math.abs(off) > CLOCK_LIMIT_S ? no(github.keeperClockOff(off), "clock") : failed(what, r.status);
};

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/\.github\/workflows\/[A-Za-z0-9._-]{1,100}\.ya?ml@[A-Za-z0-9._/*-]{1,200}$/;

function client(d: BrokerDeps, role: AppRole, cfg: Config): AppClient | string {
  const id = role === "runner" ? runnerAppId(cfg) : (() => {
    const s = sourceOf(cfg);
    return s.type === "github-actions" ? s.appId : undefined;
  })();
  if (!id) return role === "runner" ? github.noRunnerApp : github.noSourceApp;
  const pem = readHeldKey(d.keysDir, d.ownerUid, role, id);
  if (!pem) return github.keyNotWithKeeper(role === "runner" ? github.runnerWord : github.jobSourceWord);
  d.log.secret(pem);
  return new AppClient(d.sys, d.log, id, pem);
}

// Used inside the broker only, revoked once the ask is answered.
async function runnerToken(d: BrokerDeps, cfg: Config, scope: "runners" | { contents: string }): Promise<{ token: string; app: AppClient } | Answer> {
  const app = client(d, "runner", cfg);
  if (typeof app === "string") return no(app, "key");
  const inst = await app.call("GET", `/orgs/${cfg.org}/installation`);
  if (!inst.ok) return failedRes(d, github.whatRunnerInstallation, inst);
  const id = ((await bodyOf(inst)) as { id?: unknown } | undefined)?.id;
  if (!Number.isSafeInteger(id)) return no(github.runnerInstallationNoId, "server");
  const ask: TokenAsk = scope === "runners" ? { permissions: { organization_self_hosted_runners: "write" as const } } : { repositories: [scope.contents.split("/")[1]!], permissions: { contents: "read" as const } };
  const t = await app.token(id as number, ask);
  if ("status" in t) return failed(github.whatRunnerToken, t.status);
  return { token: t.token, app };
}

const isAnswer = (v: unknown): v is Answer => !!v && typeof v === "object" && "ok" in v;

async function groupOf(d: BrokerDeps, cfg: Config, token: string): Promise<RunnerGroup | Answer> {
  const served = servedRepos(cfg)[0]!;
  const r = await tokenCall(d.sys, token, "GET", `/orgs/${cfg.org}/actions/runner-groups?per_page=100`);
  if (!r.ok) return failed(github.whatRunnerGroups, r.status);
  const g = runnerGroupsOf(await bodyOf(r)).find((x) => x.name === served.runnerGroup);
  if (!g) return no(github.noRunnerGroupNamed(served.runnerGroup), "gone");
  if (g.visibility !== "selected" || g.allowsPublic) return no(github.groupMustBeSelectedPrivate(g.name), "refused");
  const repos = await tokenCall(d.sys, token, "GET", `/orgs/${cfg.org}/actions/runner-groups/${g.id}/repositories?per_page=100`);
  if (!repos.ok) return failed(github.whatGroupRepos, repos.status);
  const names = (((await bodyOf(repos)) as { repositories?: { full_name?: unknown }[] } | undefined)?.repositories ?? []).map((x) => x?.full_name);
  if (names.length !== 1 || names[0] !== served.name) return no(github.groupMustListOnly(g.name, served.name), "refused");
  return g;
}

async function groupRunners(d: BrokerDeps, cfg: Config, token: string, groupId: number): Promise<GroupRunner[] | Answer> {
  const all: GroupRunner[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await tokenCall(d.sys, token, "GET", `/orgs/${cfg.org}/actions/runner-groups/${groupId}/runners?per_page=100&page=${page}`);
    if (!r.ok) return failed(github.whatGroupRunners, r.status);
    const b = (await bodyOf(r)) as { total_count?: number; runners?: { id?: unknown; name?: unknown; labels?: { name?: unknown }[] }[] } | undefined;
    const got = (b?.runners ?? []).filter((x) => Number.isSafeInteger(x?.id) && typeof x?.name === "string").map((x) => ({ id: x.id as number, name: x.name as string, labels: (x.labels ?? []).map((l) => String(l?.name)) }));
    all.push(...got);
    if (got.length < 100 || all.length >= (b?.total_count ?? 0)) break;
  }
  return all;
}

// Every token made here is revoked before the answer goes, except the source token, which is the answer.
async function answerAsk(d: BrokerDeps, a: Ask, guard: boolean): Promise<Answer> {
  if (!(ASKS as readonly string[]).includes(a.ask)) return no(github.keeperDoesntAnswerThatAsk);
  if (GUARD_ONLY.has(a.ask) && !guard) return no(github.askIsGuards);
  if (a.ask === "settings-files" || a.ask === "runner-repos" || a.ask === "settings-rules") return settingsAsk(d, a);
  const cfg = d.settings();
  switch (a.ask) {
    case "source-token": {
      // Actions read, on one of the source's repos, for an hour. Never wider.
      const repos = servedRepos(cfg).map((r) => r.name);
      const repo = a.repo === undefined ? repos[0]! : a.repo;
      if (typeof repo !== "string" || !REPO.test(repo) || !repos.includes(repo)) return no(github.repoNotRead);
      const app = client(d, "source", cfg);
      if (typeof app === "string") return no(app, "key");
      const inst = await app.call("GET", `/repos/${repo}/installation`);
      if (!inst.ok) return failedRes(d, github.whatSourceInstallation, inst);
      const id = ((await bodyOf(inst)) as { id?: unknown } | undefined)?.id;
      if (!Number.isSafeInteger(id)) return no(github.sourceInstallationNoId, "server");
      const t = await app.token(id as number, { repositories: [repo.split("/")[1]!], permissions: { actions: "read" } });
      if ("status" in t) return failed(github.whatSourceToken, t.status);
      return { ok: true, token: t.token, ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}) };
    }
    case "jit-config": {
      const name = a.name;
      const labels = a.labels;
      if (typeof name !== "string" || !RUNNER_NAME.test(name) || !name.startsWith(`${cfg.runnerNamePrefix}-`)) return no(github.runnerNamePrefix);
      if (!Array.isArray(labels) || labels.length === 0 || labels.length > 10 || !labels.every((l) => typeof l === "string" && LABEL.test(l))) return no(github.runnerLabelsCount);
      const allowed = new Set(boxLabels(cfg));
      if (!labels.every((l) => allowed.has(l as string))) return no(github.runnerOnlyBoxLabels);
      if (a.group !== undefined && a.group !== "jobs") return no(github.runnerGoesInBoxGroup);
      const t = await runnerToken(d, cfg, "runners");
      if (isAnswer(t)) return t;
      try {
        const g = await groupOf(d, cfg, t.token);
        if (isAnswer(g)) return g;
        const r = await tokenCall(d.sys, t.token, "POST", `/orgs/${cfg.org}/actions/runners/generate-jitconfig`, { name, runner_group_id: g.id, labels, work_folder: "_work" });
        if (!r.ok) return failed(github.whatRunnerConfig, r.status);
        const b = (await bodyOf(r)) as { encoded_jit_config?: unknown; runner?: { id?: unknown } } | undefined;
        if (typeof b?.encoded_jit_config !== "string" || !Number.isSafeInteger(b.runner?.id)) return no(github.runnerConfigNone, "server");
        d.log.secret(b.encoded_jit_config);
        return { ok: true, encoded: b.encoded_jit_config, runnerId: b.runner!.id as number, groupId: g.id };
      } finally {
        await revokeToken(d.sys, t.token);
      }
    }
    case "group-state": {
      if (a.group !== undefined && a.group !== "jobs") return no(github.onlyBoxGroupRead);
      const t = await runnerToken(d, cfg, "runners");
      if (isAnswer(t)) return t;
      try {
        const g = await groupOf(d, cfg, t.token);
        if (isAnswer(g)) return g;
        const runners = await groupRunners(d, cfg, t.token, g.id);
        if (isAnswer(runners)) return runners;
        return { ok: true, group: g, runners };
      } finally {
        await revokeToken(d.sys, t.token);
      }
    }
    case "remove-runner": {
      if (!Number.isSafeInteger(a.id) || (a.id as number) <= 0) return no(github.runnerNamedById);
      const t = await runnerToken(d, cfg, "runners");
      if (isAnswer(t)) return t;
      try {
        const g = await groupOf(d, cfg, t.token);
        if (isAnswer(g)) return { ok: true, removed: null };
        const runners = await groupRunners(d, cfg, t.token, g.id);
        if (isAnswer(runners)) return runners;
        const r = runners.find((x) => x.id === a.id);
        if (!r) return { ok: true, removed: null };
        if (!r.name.startsWith(`${cfg.runnerNamePrefix}-`)) return no(github.runnerNotMadeHere);
        const del = await tokenCall(d.sys, t.token, "DELETE", `/orgs/${cfg.org}/actions/runners/${r.id}`);
        if (!del.ok && del.status !== 404) return failed(github.whatRunnerRemoval, del.status);
        return { ok: true, removed: r.id };
      } finally {
        await revokeToken(d.sys, t.token);
      }
    }
    case "org-runners": {
      // Names only; nothing that acts.
      const t = await runnerToken(d, cfg, "runners");
      if (isAnswer(t)) return t;
      try {
        const g = await tokenCall(d.sys, t.token, "GET", `/orgs/${cfg.org}/actions/runner-groups?per_page=100`);
        if (!g.ok) return failed(github.whatRunnerGroups, g.status);
        const groups = runnerGroupsOf(await bodyOf(g));
        const ours = new Set(servedRepos(cfg).map((r) => r.runnerGroup));
        const runners = [];
        for (let page = 1; page <= 5; page++) {
          const r = await tokenCall(d.sys, t.token, "GET", `/orgs/${cfg.org}/actions/runners?per_page=100&page=${page}`);
          if (!r.ok) return failed(github.whatOrgRunners, r.status);
          const got = orgRunnersOf(await bodyOf(r));
          runners.push(...got);
          if (got.length < 100) break;
        }
        const ourGroups = new Set(groups.filter((x) => ours.has(x.name)).map((x) => x.id));
        return {
          ok: true,
          groups: groups.map((x) => ({ name: x.name, ours: ours.has(x.name), isDefault: x.isDefault })),
          runners: runners.map((x) => ({ name: x.name, ours: x.groupId !== undefined && ourGroups.has(x.groupId) && x.name.startsWith(`${cfg.runnerNamePrefix}-`) })),
        };
      } finally {
        await revokeToken(d.sys, t.token);
      }
    }
    case "group-workflows": {
      // The runner group's allowed workflows put back to the settings' list. An empty list leaves the group as the admin set it.
      const want = a.workflows;
      if (!Array.isArray(want) || want.length > 100 || !want.every((w) => typeof w === "string" && WORKFLOW.test(w))) return no(github.workflowsPatterns);
      const t = await runnerToken(d, cfg, "runners");
      if (isAnswer(t)) return t;
      try {
        const g = await groupOf(d, cfg, t.token);
        if (isAnswer(g)) return g;
        const before = { restricted: g.restricted, workflows: g.workflows };
        if (want.length === 0) return { ok: true, did: "left", group: g.name, before, allowsPublic: g.allowsPublic };
        const same = g.restricted && g.workflows.length === want.length && [...want].sort().every((w, i) => w === [...g.workflows].sort()[i]);
        if (same) return { ok: true, did: "kept", group: g.name, before, allowsPublic: g.allowsPublic };
        const r = await tokenCall(d.sys, t.token, "PATCH", `/orgs/${cfg.org}/actions/runner-groups/${g.id}`, { restricted_to_workflows: true, selected_workflows: want });
        if (!r.ok) return failed(github.whatGroupWorkflows, r.status);
        return { ok: true, did: "corrected", group: g.name, before, allowsPublic: g.allowsPublic };
      } finally {
        await revokeToken(d.sys, t.token);
      }
    }
  }
  return no(github.keeperDoesntAnswerThatAsk);
}


const BOX = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHA = /^[0-9a-f]{40}$/;
const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export const SETTINGS_FILE_MAX = 256 * 1024;

function runnerIdOf(d: BrokerDeps): number | undefined {
  try {
    return runnerAppId(d.settings());
  } catch {
    const r = d.box?.()?.runnerApp as { appId?: unknown } | undefined;
    return Number.isSafeInteger(r?.appId) && (r!.appId as number) > 0 ? (r!.appId as number) : undefined;
  }
}

const call = (d: BrokerDeps, token: string, path: string, headers: Record<string, string> = {}) =>
  d.sys.fetch(`https://api.github.com${path}`, { method: "GET", headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "taskbox", Authorization: `Bearer ${token}`, ...headers }, redirect: "error", signal: d.sys.timeout(30_000) });

async function fileAt(d: BrokerDeps, token: string, repo: string, path: string, sha: string): Promise<string | undefined | Answer> {
  const r = await call(d, token, `/repos/${repo}/contents/${path}?ref=${sha}`);
  if (r.status === 404) return undefined;
  if (!r.ok) return failedRes(d, github.whatSettingsFile(path), r);
  const b = (await bodyOf(r)) as { type?: unknown; encoding?: unknown; content?: unknown; size?: unknown } | undefined;
  if (b?.type !== "file" || b.encoding !== "base64" || typeof b.content !== "string" || !Number.isSafeInteger(b.size) || (b.size as number) > SETTINGS_FILE_MAX) return no(github.settingsFileTooBig(path, SETTINGS_FILE_MAX / 1024), "refused");
  return Buffer.from(b.content, "base64").toString("utf8");
}

async function settingsAsk(d: BrokerDeps, a: Ask): Promise<Answer> {
  const id = runnerIdOf(d);
  if (!id) return no(github.noRunnerApp, "key");
  const pem = readHeldKey(d.keysDir, d.ownerUid, "runner", id);
  if (!pem) return no(github.runnerKeyNotWithKeeper, "key");
  const app = new AppClient(d.sys, d.log, id, pem);
  if (a.ask === "runner-repos") {
    if (typeof a.org !== "string" || !ORG.test(a.org)) return no(github.orgIsName);
    const inst = await app.call("GET", `/orgs/${a.org}/installation`);
    if (!inst.ok) return failedRes(d, github.whatRunnerInstallation, inst);
    const iid = ((await bodyOf(inst)) as { id?: unknown } | undefined)?.id;
    if (!Number.isSafeInteger(iid)) return no(github.runnerInstallationNoId, "server");
    const t = await app.token(iid as number, { permissions: { metadata: "read" } });
    if ("status" in t) return failed(github.whatRunnerToken, t.status);
    try {
      const repos = await tokenRepos(d.sys, t.token);
      if ("status" in repos) return failed(github.whatRunnerRepos, repos.status);
      return { ok: true, repos: repos.filter((r) => REPO.test(r)) };
    } finally {
      await revokeToken(d.sys, t.token);
    }
  }
  const repo = a.repo;
  if (typeof repo !== "string" || !REPO.test(repo)) return no(github.settingsRepoIsOwnerName);
  const inst = await app.call("GET", `/repos/${repo}/installation`);
  if (!inst.ok) return inst.status === 404 ? no(github.runnerNotInstalledOn(repo), "gone") : failedRes(d, github.whatSettingsInstallation, inst);
  const iid = ((await bodyOf(inst)) as { id?: unknown } | undefined)?.id;
  if (!Number.isSafeInteger(iid)) return no(github.runnerInstallationNoId, "server");
  const t = await app.token(iid as number, { repositories: [repo.split("/")[1]!], permissions: { contents: "read" } });
  if ("status" in t) return failed(github.whatSettingsToken, t.status);
  try {
    if (a.ask === "settings-rules") {
      const r = await call(d, t.token, `/repos/${repo}`);
      if (!r.ok) return failedRes(d, github.whatSettingsRepo, r);
      const branch = ((await bodyOf(r)) as { default_branch?: unknown } | undefined)?.default_branch;
      if (typeof branch !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) return no(github.settingsNoDefaultBranch, "server");
      const rules = await call(d, t.token, `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
      if (!rules.ok) return { ok: true, branch, known: false, status: rules.status };
      const list = await bodyOf(rules);
      const types = Array.isArray(list) ? list.map((x) => (x as { type?: unknown })?.type).filter((x): x is string => typeof x === "string") : [];
      return { ok: true, branch, known: true, pullRequest: types.includes("pull_request") };
    }
    const box = a.box;
    if (typeof box !== "string" || !BOX.test(box)) return no(github.boxNameIsLabel);
    const etag = typeof a.etag === "string" && /^[\x21-\x7e]{1,200}$/.test(a.etag) ? a.etag : undefined;
    const head = await call(d, t.token, `/repos/${repo}/commits/HEAD`, etag ? { "If-None-Match": etag } : {});
    if (head.status === 304) return { ok: true, unchanged: true };
    if (!head.ok) return failedRes(d, github.whatSettingsHead, head);
    const sha = ((await bodyOf(head)) as { sha?: unknown } | undefined)?.sha;
    if (typeof sha !== "string" || !SHA.test(sha)) return no(github.settingsHeadNoCommit, "server");
    const tag = head.headers.get("etag");
    const product = await fileAt(d, t.token, repo, "taskbox.json", sha);
    if (isAnswer(product)) return product;
    const overlay = await fileAt(d, t.token, repo, `boxes/${box}.json`, sha);
    if (isAnswer(overlay)) return overlay;
    return { ok: true, sha, ...(tag && /^[\x21-\x7e]{1,200}$/.test(tag) ? { etag: tag } : {}), ...(product !== undefined ? { product } : {}), ...(overlay !== undefined ? { overlay } : {}) };
  } finally {
    await revokeToken(d.sys, t.token);
  }
}

// What may leave: no key, no JWT. A source token and a JIT config are the two asks whose answer is a
// credential, each the ask's own.
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
export const leaks = (text: string) => PEM.test(text) || JWT.test(text);

// Each hour's line is written even with no counts, so a missing line says the keeper isn't writing.
export class Used {
  private hour = "";
  private counts = new Map<string, number>();
  constructor(
    private write: (line: string) => void,
    private now: () => number,
  ) {}
  private at = () => new Date(this.now()).toISOString().slice(0, 13);
  tick(): void {
    const hour = this.at();
    if (hour === this.hour) return;
    if (this.hour) this.write(JSON.stringify({ type: "key.used", hour: this.hour, counts: Object.fromEntries([...this.counts].sort()) }));
    this.hour = hour;
    this.counts.clear();
  }
  seen(ask: string): number {
    this.tick();
    return this.counts.get(ask) ?? 0;
  }
  count(ask: string, ok: boolean): void {
    this.tick();
    const k = `${ask}${ok ? "" : ".refused"}`;
    this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
  }
}

export async function handle(d: BrokerDeps, text: string, guard: boolean, used?: Used): Promise<string> {
  let a: unknown;
  let out: Answer;
  try {
    if (text.length > ASK_MAX) throw new Error("too long");
    a = JSON.parse(text);
  } catch {
    a = undefined;
  }
  if (!a || typeof a !== "object" || Array.isArray(a) || typeof (a as Ask).ask !== "string") out = no(github.notAnAsk);
  else if (used && PER_HOUR[(a as Ask).ask] !== undefined && used.seen((a as Ask).ask) >= PER_HOUR[(a as Ask).ask]!) out = no(github.keeperAnswersAtMost((a as Ask).ask, PER_HOUR[(a as Ask).ask]!), "rate");
  else {
    try {
      // The keeper logs no token, so it keeps none to redact: each ask's secrets go with it.
      out = await answerAsk({ ...d, log: { secret: () => {}, write: (l) => d.log.write(l) } }, a as Ask, guard);
    } catch (e) {
      out = e instanceof GitHubError ? no(e.message, e.kind as FailClass) : no(github.githubUnreachableNamed(String((e as Error)?.name ?? "error").slice(0, 40)), (e as Error)?.name === "TimeoutError" ? "timeout" : "network");
    }
  }
  used?.count(typeof (a as Ask | undefined)?.ask === "string" && (ASKS as readonly string[]).includes((a as Ask).ask) ? (a as Ask).ask : "unknown", out.ok);
  const line = JSON.stringify(out);
  // A last check: an answer that would carry a key or a JWT is never sent.
  if (leaks(line)) return JSON.stringify(no(github.answerHeldBack, "server"));
  return line;
}


// A socket left from the keeper's last run is removed: only a socket, never anything else.
function clearSocket(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSocket()) unlinkSync(path);
    else throw new Error(github.notASocket(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export interface Served {
  stop(): void;
}

// One ask per connection; a slow or large asker is cut off.
export function serve(d: BrokerDeps, path: string, guard: boolean, used: Used, mode: number): Served {
  clearSocket(path);
  const server = createServer((s) => {
    let buf = "";
    let asked = false;
    const cut = d.sys.after(ASK_MS, () => s.destroy(), { unref: true });
    s.on("data", (chunk) => {
      if (asked) return;
      buf += Buffer.from(chunk).toString("utf8");
      if (buf.length > ASK_MAX + 1) {
        asked = true;
        s.end(`${JSON.stringify(no(github.notAnAsk))}\n`);
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      asked = true;
      void handle(d, buf.slice(0, nl), guard, used).then((line) => s.end(`${line}\n`));
    });
    s.on("close", () => cut());
    s.on("error", () => {});
  });
  server.listen(path);
  // listen is synchronous for a unix path on macOS, but the chmod waits for it to be sure.
  const setMode = () => {
    try {
      chmodSync(path, mode);
    } catch {}
  };
  setMode();
  server.on("listening", setMode);
  return { stop: () => void server.close() };
}

export function runBroker(d: BrokerDeps, o: { socket: string; guardSocket: string; usedFile: string }): Served {
  const used = new Used((line) => {
    try {
      appendFileSync(o.usedFile, `${line}\n`, { mode: 0o600 });
    } catch {}
  }, () => d.sys.now());
  // The service account reaches the first through the folder's ACL, so the socket itself is open; the
  // guard's folder lets root alone in.
  const a = serve(d, o.socket, false, used, 0o666);
  const b = serve(d, o.guardSocket, true, used, 0o600);
  const flush = d.sys.every(60_000, () => used.tick());
  return {
    stop: () => {
      flush();
      a.stop();
      b.stop();
    },
  };
}


export async function askBroker(socket: string, ask: Ask, timeoutMs = ASK_MS, clock: Pick<Clock, "after"> = realClock): Promise<Answer> {
  return new Promise<Answer>((resolve) => {
    let buf = "";
    let done = false;
    const finish = (a: Answer) => {
      if (done) return;
      done = true;
      cancel();
      resolve(a);
    };
    const cancel = clock.after(timeoutMs, () => finish(no(github.keeperDidntAnswerInTime, "timeout")));
    const s = connect({ path: socket }, () => s.write(`${JSON.stringify(ask)}\n`));
    s.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      if (buf.length > ANSWER_MAX) {
        s.destroy();
        finish(no(github.keeperAnswerTooLong, "server"));
      }
    });
    s.on("close", () => {
      try {
        const v = JSON.parse(buf.split("\n")[0] ?? "") as Answer;
        finish(v && typeof v === "object" && typeof v.ok === "boolean" ? v : no(github.keeperAnswerNotOne, "server"));
      } catch {
        finish(no(github.keeperAnswerNotOne, "server"));
      }
    });
    s.on("error", () => finish(no(github.keeperNotRunning, "network")));
  });
}

export type Asker = (ask: Ask) => Promise<Answer>;
export const askerFor = (socket: string): Asker => (ask) => askBroker(socket, ask);

const raise = (a: Extract<Answer, { ok: false }>): never => {
  throw new GitHubError(a.class === "ask" ? "refused" : a.class, null, a.why);
};

// token("runners") hands back no token: the asks need none, and the loop holds none.
const NO_TOKEN = "taskbox-broker";
export class BrokerGitHub extends GitHub {
  constructor(
    sys: Sys,
    private bcfg: Config,
    log: Log,
    private ask: Asker,
  ) {
    super(sys, bcfg, "", log);
  }
  override async appCheck(): Promise<{ offsetS: number | null }> {
    const a = await this.ask({ ask: "group-state" });
    if (!a.ok) raise(a);
    return { offsetS: null };
  }
  override async token(_scope: "contents" | "runners"): Promise<string> {
    return NO_TOKEN;
  }
  override async mainCommit(_token: string): Promise<string> {
    return "unknown";
  }
  override async head(_token: string, _ref: string): Promise<Head> {
    return { sha: "unknown", short: "unknown", pr: 0, title: "", mergedAt: "" };
  }
  override async runnerGroupId(_token: string): Promise<number> {
    const a = await this.ask({ ask: "group-state" });
    if (!a.ok) {
      if (a.class === "refused" || a.class === "gone") throw new Error(a.why);
      raise(a);
    }
    const id = (a as { group?: { id?: unknown } }).group?.id;
    if (!Number.isSafeInteger(id)) throw new GitHubError("server", null, github.keeperAnswerNoGroup);
    return id as number;
  }
  override async groupRunners(_token: string, _groupId: number): Promise<GroupRunner[]> {
    const a = await this.ask({ ask: "group-state" });
    if (!a.ok) raise(a);
    const list = (a as { runners?: unknown }).runners;
    return Array.isArray(list) ? (list as GroupRunner[]) : [];
  }
  override async jitConfig(_token: string, _groupId: number, name: string, labels: string[] = [this.bcfg.label]): Promise<{ encoded: string; runnerId: number }> {
    const a = await this.ask({ ask: "jit-config", name, labels });
    if (!a.ok) raise(a);
    const r = a as { encoded?: unknown; runnerId?: unknown };
    if (typeof r.encoded !== "string" || !Number.isSafeInteger(r.runnerId)) throw new GitHubError("server", null, github.keeperAnswerNoRunnerConfig);
    return { encoded: r.encoded, runnerId: r.runnerId as number };
  }
  override async deleteRunner(_token: string, id: number): Promise<void> {
    const a = await this.ask({ ask: "remove-runner", id });
    if (!a.ok) throw new Error(a.why);
  }
}

export const brokerSourceTokens = (ask: Asker) => async (repo: string): Promise<string> => {
  const a = await ask({ ask: "source-token", repo });
  if (!a.ok) throw new Error(a.why);
  const t = (a as { token?: unknown }).token;
  if (typeof t !== "string" || !t) throw new Error(github.keeperAnswerNoToken);
  return t;
};

export function brokerHere(socket: string): boolean {
  try {
    return lstatSync(socket).isSocket();
  } catch {
    return false;
  }
}

export async function keeperBeat(sys: Pick<Sys, "run" | "now">, file: string, uid: number, pid: number): Promise<() => Promise<void>> {
  const { beatNow, writeBeat } = await import("./guardwatch.ts");
  const { bootId } = await import("./core/boot.ts");
  const boot = await bootId(sys);
  // Never throws: a beat that can't be written leaves the last one to age, and the guard alarms on it.
  return async () => {
    try {
      const b = await beatNow(sys, pid, boot);
      if (b) writeBeat(file, b, uid);
    } catch {}
  };
}
