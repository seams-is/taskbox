// What GitHub jobs need: one GitHub App for this Mac, made from a manifest in the person's own browser and
// installed by them on their org (github-app.ts, listen.ts). The App's key stays in the user's own taskbox
// folder (0700, the key 0600); nothing of it is sent anywhere but GitHub. The agent reads it from GitHub each time it is judged: the App answers, installed once, on the
// org, on selected repositories, with its own rights and no more.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realClock } from "../clock.ts";
import { say } from "../../copy/copy.ts";
import { AppClient, apiCall, appName, bodyOf, conversionProblem, type GithubSys, hookProblem, installationProblem, installationPage, installationsOf, installPage, publicProblem, runnerGroup } from "./github-app.ts";
import { type ListenEvent, serveOnce } from "./listen.ts";

export const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export const WAIT_MS = 10 * 60_000;
export const POLL_MS = 5_000;

export interface GithubRecord {
  org: string;
  appId: number;
  slug: string;
}

export type { GithubSys };
export const realGithubSys: GithubSys = { ...realClock, fetch: (url, init) => fetch(url, init) };
const quiet = { secret: () => {} };

export const githubDir = (support: string) => join(support, "github");

export function readGithub(support: string): { rec: GithubRecord; pem: string } | undefined {
  try {
    const rec = JSON.parse(readFileSync(join(githubDir(support), "app.json"), "utf8")) as GithubRecord;
    const pem = readFileSync(join(githubDir(support), "app.pem"), "utf8");
    return ORG.test(rec.org) && Number.isSafeInteger(rec.appId) && typeof rec.slug === "string" ? { rec, pem } : undefined;
  } catch {
    return undefined;
  }
}

function writeGithub(support: string, rec: GithubRecord, pem: string): void {
  const dir = githubDir(support);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [n, body, mode] of [["app.pem", pem, 0o600], ["app.json", `${JSON.stringify(rec)}\n`, 0o600]] as const) {
    writeFileSync(join(dir, `${n}.new`), body, { mode });
    renameSync(join(dir, `${n}.new`), join(dir, n));
  }
}

// What GitHub's answer says about the App, read fresh each time: nothing of an earlier answer is kept. open is the
// page that fixes it; remake, that only a new App will (its key is refused).
export type GithubRead = { state: "done" | "waiting-on-you" | "failed"; detail: string; open?: string; remake?: true };

// What GitHub jobs need from GitHub, read from GitHub's API each time it is judged (resumeNeeds: each minute, or
// when the person looks): the App answers, installed once on the org, on selected repositories that are there,
// not suspended, with its own rights. No webhook tells taskbox of a change, so this read is how it notices.
export async function proveGithub(sys: GithubSys, support: string): Promise<GithubRead> {
  const got = readGithub(support);
  if (!got) return { state: "waiting-on-you", detail: "GitHub isn't connected yet" };
  const { org, slug } = got.rec;
  const offline: GithubRead = { state: "failed", detail: "GitHub couldn't be reached (is this Mac online?): retrying each minute" };
  const odd = (status: number, what: string): GithubRead => ({ state: "failed", detail: `GitHub answered ${status} for ${slug}'s ${what}: retrying each minute` });
  const refused: GithubRead = { state: "waiting-on-you", detail: `GitHub refuses ${slug} (deleted, or its key revoked): reconnect GitHub`, remake: true };
  const app = new AppClient(sys, quiet, got.rec.appId, got.pem);
  const r = await app.installations().catch(() => undefined);
  if (!r) return offline;
  if (r.status === 401) return refused;
  const list = r.ok ? installationsOf(await bodyOf(r)) : undefined;
  if (!list) return odd(r.status, "installations");
  const one = installationProblem(list, { org, slug });
  if ("why" in one) return { state: "waiting-on-you", detail: `${slug}: ${one.why}`, ...(one.remake ? { remake: true } : {}), ...(one.where === "install" ? { open: installPage(slug) } : one.where && list[0] ? { open: installationPage(org, list[0].id) } : {}) };
  // Which repositories it reaches, and the runner group (runnerGroup), with a token that may do only that.
  const t = await app.call("POST", `/app/installations/${one.id}/access_tokens`, { permissions: { metadata: "read", organization_self_hosted_runners: "write" } }).catch(() => undefined);
  if (!t) return offline;
  if (t.status === 401 || t.status === 404) return refused;
  const token = ((await bodyOf(t)) as { token?: unknown } | undefined)?.token;
  if (!t.ok || typeof token !== "string") return odd(t.status, "installation token");
  const repos = await apiCall(sys, "GET", "/installation/repositories?per_page=1", token).catch(() => undefined);
  if (!repos) return offline;
  const n = repos.ok ? ((await bodyOf(repos)) as { total_count?: unknown } | undefined)?.total_count : undefined;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return odd(repos.status, "repositories");
  const page = installationPage(org, one.id);
  if (n === 0) return { state: "waiting-on-you", detail: `${slug}: it can reach no repositories. Pick the ones whose jobs this Mac runs at ${page}`, open: page };
  const g = await runnerGroup(sys, token, org).catch(() => undefined);
  if (!g) return offline;
  if ("status" in g) return { state: "failed", detail: say("github.group-unread", { status: g.status, org }) };
  if ("why" in g) return { state: "waiting-on-you", detail: g.why, open: g.open };
  return { state: "done", detail: `${slug} on ${org}, ${n} ${n === 1 ? "repository" : "repositories"}` };
}

export interface ConnectDeps {
  sys: GithubSys;
  support: string;
  open(urlOrFile: string): void; // the browser, with /usr/bin/open
  say(line: string): void;
}

// taskbox connect github ORG, at the Mac: the person's browser makes the App and installs it.
export async function connectGithub(d: ConnectDeps, org: string): Promise<boolean> {
  if (!ORG.test(org)) return d.say(`${org} isn't a GitHub organisation name`), false;
  // Run again for the org it is connected to: GitHub is read again, and what needs fixing opens; a new App only
  // when GitHub refuses this one.
  const had = readGithub(d.support);
  if (had && had.rec.org.toLowerCase() === org.toLowerCase()) {
    const p = await proveGithub(d.sys, d.support);
    if (!p.remake) {
      if (p.state === "done") return d.say(`Connected: ${p.detail}.`), true;
      d.say(p.detail);
      if (p.open) d.open(p.open);
      return waitConnected(d);
    }
  }
  const since = d.sys.now();
  const state = randomBytes(32).toString("hex");
  const pageToken = randomBytes(32).toString("hex");
  const name = appName(org, randomBytes(2).toString("hex"));
  const code = await new Promise<ListenEvent>((resolve) => {
    // The page's token goes to the browser in a private file, never on open's command line.
    serveOnce({ org, appName: name, state, pageToken, minutes: 10, watch: process.pid, open: true }, (e) => {
      if ("port" in e) d.say(`You need to be an owner of ${org}. Your browser opens GitHub to make ${name}: click Create GitHub App. Waiting up to 10 minutes.`);
      else resolve(e);
    }, { opener: (f) => d.open(f) });
  });
  if (!("code" in code)) return d.say("GitHub didn't send the App back within 10 minutes. Run taskbox connect github again."), false;
  const res = await apiCall(d.sys, "POST", `/app-manifests/${encodeURIComponent(code.code)}/conversions`).catch(() => undefined);
  if (!res?.ok) return d.say(`GitHub didn't hand over the App (${res ? `it answered ${res.status}` : "it couldn't be reached"}). If ${name} is listed in ${org}'s GitHub Apps, delete it there, then run taskbox connect github again.`), false;
  const conv = conversionProblem(await bodyOf(res), { org, since });
  if ("why" in conv) return d.say(`GitHub made an App taskbox won't use: ${conv.why}. Nothing was kept.`), false;
  const app = new AppClient(d.sys, quiet, conv.id, conv.pem);
  const hook = await app.call("GET", "/app/hook/config").catch(() => undefined);
  const why = (hook ? hookProblem(hook.status, await bodyOf(hook), org) : "GitHub couldn't be reached") ?? publicProblem((await apiCall(d.sys, "GET", `/apps/${conv.slug}`).catch(() => undefined))?.status ?? 0);
  if (why) return d.say(`${conv.slug} won't be used: ${why}. Delete it in ${org}'s GitHub Apps, then run taskbox connect github again.`), false;
  writeGithub(d.support, { org, appId: conv.id, slug: conv.slug }, conv.pem);
  d.say(`Made ${conv.slug}. On the next page choose Only select repositories, pick the repositories whose jobs this Mac runs, and click Install.`);
  d.open(installPage(conv.slug));
  return waitConnected(d);
}

// Until GitHub says the App is installed as it should be, for up to 10 minutes.
async function waitConnected(d: ConnectDeps): Promise<boolean> {
  const until = d.sys.now() + WAIT_MS;
  for (;;) {
    const p = await proveGithub(d.sys, d.support);
    if (p.state === "done") return d.say(`Connected: ${p.detail}.`), true;
    if (d.sys.now() >= until) return d.say(`Not connected yet: ${p.detail}. taskbox checks again each minute, and taskbox status reads it again.`), false;
    await d.sys.sleep(POLL_MS);
  }
}

