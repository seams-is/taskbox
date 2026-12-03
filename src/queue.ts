// Which jobs wait on GitHub per kind of VM, read through a second App with Actions read only, installed on the jobsFrom repository only.
// The first App never gets that repository, or its key could mint tokens for its source. Only labels, statuses and times are read.
import { serviceName } from "./names.ts";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { appJwt } from "./github.ts";
import { classify, type GitHubError } from "./ghfail.ts";
import { type Config, sourceAppId, sourceOf } from "./config.ts";
import type { WaitingItem } from "./source.ts";
import type { Log } from "./log.ts";
import type { Sys } from "./sys.ts";
import { jobs } from "./copy/index.ts";

const API = "https://api.github.com";
export const TOKEN_KEEP_MS = 55 * 60_000;
export const MAX_RUNS = 30;
export const READ_DEADLINE_MS = 60_000;
export const MAX_JOBS = 500;

export class QueueError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly failure?: GitHubError,
  ) {
    super(message);
  }
}

export function queueWhy(e: unknown): string {
  if (e instanceof QueueError && (e.status === 403 || e.status === 404)) return jobs.queueCantRead;
  if (e instanceof QueueError && e.status === 401) return jobs.queueKeyRefused;
  return jobs.queueUnreadable;
}

// Why the second App's key can't be used, or undefined. It sits in root's own folder, outside every install and the service's home, so the
// service can read it but can't replace it or plant a link in its place.
export function actionsKeyProblem(dir: string, file: string, serviceUid: number | undefined, rootUid = 0): string | undefined {
  let d;
  try {
    d = lstatSync(dir);
  } catch {
    return jobs.queueKeyNotOnBox;
  }
  if (d.isSymbolicLink() || !d.isDirectory()) return jobs.queueNotFolder(dir);
  if (d.uid !== rootUid) return jobs.queueNotRoots(dir);
  if ((d.mode & 0o077) !== 0) return jobs.queueOpen(dir);
  let f;
  try {
    f = lstatSync(file);
  } catch {
    return jobs.queueKeyNotOnBox;
  }
  if (f.isSymbolicLink() || !f.isFile()) return jobs.queueKeyNotPlain;
  if (serviceUid === undefined || f.uid !== serviceUid) return jobs.queueKeyNotService(serviceName());
  if ((f.mode & 0o7777) !== 0o600) return jobs.queueKeyMode;
  if (f.nlink !== 1) return jobs.queueKeyLinks;
  if (f.size === 0 || f.size > 20_000) return jobs.queueKeySize;
  return undefined;
}

export function readActionsKey(dir: string, file: string, serviceUid: number | undefined, rootUid = 0): string | undefined {
  if (actionsKeyProblem(dir, file, serviceUid, rootUid)) return undefined;
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== serviceUid || (st.mode & 0o7777) !== 0o600 || st.size > 20_000) return undefined;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export class QueueReader {
  private token?: { value: string; at: number };
  private etags = new Map<string, { etag: string; body: unknown }>();
  private seen = new Map<string, { etag: string; body: unknown }>();
  private owner: string;
  private repo: string;
  private runJobs = new Map<string, { updatedAt?: string; jobs: unknown[] }>();
  lastLook?: { counted: number; limit?: number };
  private counted = 0;
  private limit?: number;
  private deadline?: AbortSignal;
  tokens?: (repo: string) => Promise<string>;

  constructor(
    private sys: Sys,
    private appId: number,
    private pem: string,
    jobsFrom: string,
    private log: Log,
    private events: string[] = [],
    private deadlineMs = READ_DEADLINE_MS,
  ) {
    const [o, r] = jobsFrom.split("/");
    if (!o || !r) throw new Error(jobs.queueJobsFromShape);
    this.owner = o;
    this.repo = r;
  }

  private async call(method: string, path: string, auth: string, body?: unknown, etag?: string): Promise<Response> {
    return this.sys.fetch(API + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "taskbox",
        Authorization: `Bearer ${auth}`,
        ...(etag ? { "If-None-Match": etag } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: this.deadline ? AbortSignal.any([this.sys.timeout(15_000), this.deadline]) : this.sys.timeout(15_000),
    });
  }

  private async tokenNow(): Promise<string> {
    const now = this.sys.now();
    const kept = this.token;
    if (kept && now - kept.at < TOKEN_KEEP_MS) return kept.value;
    if (this.tokens) {
      const token = await this.tokens(`${this.owner}/${this.repo}`);
      this.log.secret(token);
      this.token = { value: token, at: now };
      return token;
    }
    const jwt = appJwt(this.appId, this.pem, now);
    this.log.secret(jwt);
    const inst = await this.call("GET", `/repos/${this.owner}/${this.repo}/installation`, jwt);
    if (!inst.ok) throw new QueueError(jobs.queueAnsweredInstallation(inst.status), inst.status, classify(inst, now, jobs.queueTheInstallation));
    const { id } = (await inst.json()) as { id?: unknown };
    if (!Number.isInteger(id)) throw new QueueError(jobs.queueInstallationNoId);
    const repositories = [this.repo];
    const res = await this.call("POST", `/app/installations/${id}/access_tokens`, jwt, { repositories, permissions: { actions: "read" } });
    if (!res.ok) throw new QueueError(jobs.queueAnsweredToken(res.status), res.status, classify(res, now, jobs.queueTheToken));
    const { token } = (await res.json()) as { token?: unknown };
    if (typeof token !== "string" || !token) throw new QueueError(jobs.queueTokenNone);
    this.log.secret(token);
    this.token = { value: token, at: now };
    return token;
  }

  async actionsRead(repo: string): Promise<string> {
    if (repo === `${this.owner}/${this.repo}`) return this.tokenNow();
    throw new Error(jobs.queueTokenWrongRepo);
  }

  private async get<T>(path: string): Promise<T> {
    const token = await this.tokenNow();
    const seen = this.etags.get(path) ?? this.seen.get(path);
    const res = await this.call("GET", path, token, undefined, seen?.etag);
    if (res.status !== 304) this.counted++;
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    if (Number.isSafeInteger(limit) && limit > 0) this.limit = limit;
    if (res.status === 304 && seen) {
      this.etags.set(path, seen);
      return seen.body as T;
    }
    if (res.status === 401) this.token = undefined;
    if (!res.ok) throw new QueueError(jobs.queueAnswered(res.status, path.split("?")[0]!), res.status, classify(res, this.sys.now(), jobs.queueTheQueue));
    const body = (await res.json()) as T;
    const etag = res.headers.get("etag");
    if (etag) this.etags.set(path, { etag, body });
    return body;
  }

  async waiting(labels: string[]): Promise<Map<string, number>> {
    const oldest = new Map<string, number>();
    for (const j of await this.queued(labels)) if (!oldest.has(j.label) || j.at < oldest.get(j.label)!) oldest.set(j.label, j.at);
    return oldest;
  }

  async queued(labels: string[]): Promise<{ label: string; at: number }[]> {
    const out: { label: string; at: number }[] = [];
    for (const it of await this.items()) {
      const label = labels.find((l) => it.labels.includes(l));
      if (label) out.push({ label, at: it.queuedAt });
    }
    return out;
  }

  // A job with a label out of shape, or more than 16, fits no kind. Queued jobs sit in queued and in-progress runs, so both are read; the runs of the events the classes name come first.
  async items(): Promise<WaitingItem[]> {
    this.deadline = this.sys.timeout(this.deadlineMs);
    this.counted = 0;
    try {
      return await this.look();
    } finally {
      this.deadline = undefined;
      this.lastLook = { counted: this.counted, ...(this.limit ? { limit: this.limit } : {}) };
    }
  }

  private async look(): Promise<WaitingItem[]> {
    const kept = new Map(this.etags);
    this.etags.clear();
    this.seen = kept;
    const jobsSeen = new Map<string, { updatedAt?: string; jobs: unknown[] }>();
    const out = await this.itemsOf(`${this.owner}/${this.repo}`, MAX_RUNS, MAX_JOBS, jobsSeen);
    this.runJobs = jobsSeen;
    return out;
  }

  private async itemsOf(full: string, maxRuns: number, maxJobs: number, jobsSeen: Map<string, { updatedAt?: string; jobs: unknown[] }>): Promise<WaitingItem[]> {
    const base = `/repos/${full}/actions`;
    const runs: { id: number; event?: string; updatedAt?: string }[] = [];
    const lists = [...this.events.flatMap((e) => ["queued", "in_progress"].map((st) => `${base}/runs?status=${st}&event=${e}&per_page=50`)), `${base}/runs?status=queued&per_page=50`, `${base}/runs?status=in_progress&per_page=50`];
    for (const path of lists) {
      const r = await this.get<{ workflow_runs?: { id?: unknown; event?: unknown; updated_at?: unknown }[] }>(path);
      for (const run of r.workflow_runs ?? []) {
        if (!Number.isInteger(run.id) || runs.some((x) => x.id === run.id)) continue;
        const event = typeof run.event === "string" && /^[a-z][a-z_]{0,40}$/.test(run.event) ? run.event : undefined;
        runs.push({ id: run.id as number, ...(event ? { event } : {}), ...(typeof run.updated_at === "string" ? { updatedAt: run.updated_at } : {}) });
      }
    }
    const out: WaitingItem[] = [];
    for (const run of runs.slice(0, maxRuns)) {
      const k = `${full}#${run.id}`;
      const before = this.runJobs.get(k);
      let list: unknown[];
      if (before && run.updatedAt !== undefined && before.updatedAt === run.updatedAt) list = before.jobs;
      else list = (await this.get<{ jobs?: unknown[] }>(`${base}/runs/${run.id}/jobs?filter=latest&per_page=100`)).jobs ?? [];
      jobsSeen.set(k, { updatedAt: run.updatedAt, jobs: list });
      for (const job of list as { id?: unknown; status?: unknown; labels?: unknown; created_at?: unknown }[]) {
        if (!job || job.status !== "queued" || !Array.isArray(job.labels)) continue;
        const at = typeof job.created_at === "string" ? Date.parse(job.created_at) : NaN;
        const raw = job.labels as unknown[];
        const shaped = raw.filter((l): l is string => typeof l === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/.test(l));
        const odd = shaped.length !== raw.length || raw.length > 16 || !raw.length;
        const key = Number.isInteger(job.id) ? `gh-${job.id}` : `gh-${run.id}-${out.length}`;
        out.push({ key, labels: [...new Set(shaped)].slice(0, 16), queuedAt: Number.isFinite(at) ? at : this.sys.now(), origin: run.event ? { event: run.event, trusted: true } : { trusted: false }, ...(odd ? { odd: true } : {}) });
        if (out.length >= maxJobs) return out;
      }
    }
    return out;
  }
}

export function brokerQueueReader(sys: Sys, cfg: Config, log: Log, tokens: (repo: string) => Promise<string>): QueueReader | string {
  const appId = sourceAppId(cfg);
  if (!appId) return (cfg.base ?? cfg).sources?.[0]?.type === "none" ? jobs.jobSourceIsNone : jobs.queueNoApp;
  const events = [...new Set(((cfg.base ?? cfg).classes ?? []).flatMap((r) => r.when.event ?? []))].slice(0, 4);
  const r = new QueueReader(sys, appId, "", cfg.jobsFrom, log, events);
  r.tokens = tokens;
  return r;
}

export function queueReaderFor(sys: Sys, cfg: Config, keyDir: string, keyPath: string, serviceUid: number | undefined, log: Log, rootUid = 0): QueueReader | string {
  const appId = sourceAppId(cfg);
  if (!appId) return (cfg.base ?? cfg).sources?.[0]?.type === "none" ? jobs.jobSourceIsNone : jobs.queueNoApp;
  const why = actionsKeyProblem(keyDir, keyPath, serviceUid, rootUid);
  if (why) return why;
  const pem = readActionsKey(keyDir, keyPath, serviceUid, rootUid);
  if (!pem) return jobs.queueKeyUnreadable;
  log.secret(pem);
  const events = [...new Set(((cfg.base ?? cfg).classes ?? []).flatMap((r) => r.when.event ?? []))].slice(0, 4);
  return new QueueReader(sys, appId, pem, cfg.jobsFrom, log, events);
}

export const SECOND_KEY_ROW = jobs.rowJobSourceKey;
export async function secondKeyRow(c: { cfg: Config; paths: { actionsKeyDir: string; actionsKey: string }; uid: number; serviceUid: number | undefined; rootUid?: number }): Promise<{ status: "OK" | "FAIL" | "SKIP"; detail: string }> {
  const appId = sourceAppId(c.cfg);
  if (!appId) return { status: "SKIP", detail: jobs.queueRowNoApp };
  if (c.uid !== (c.rootUid ?? 0) && c.uid !== c.serviceUid) return { status: "SKIP", detail: jobs.queueRowRunAs(serviceName()) };
  const why = actionsKeyProblem(c.paths.actionsKeyDir, c.paths.actionsKey, c.serviceUid, c.rootUid ?? 0);
  if (why) return { status: "FAIL", detail: jobs.queueRowFail(why) };
  const src = sourceOf(c.cfg);
  const name = src.type === "github-actions" && src.app ? jobs.queueAppNamed(src.app, appId) : jobs.connectAppId(appId);
  const from = c.cfg.boxKeys?.includes("sources") ? jobs.queueFromBox : jobs.queueFromRelease;
  return { status: "OK", detail: jobs.queueRowOk(serviceName(), name, from) };
}
