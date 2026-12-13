// What GitHub jobs need: one GitHub App for this Mac, made from a manifest in the person's own browser and
// installed by them on their org (github-app.ts, listen.ts). The App's record stays in the user's own workshop
// folder (0700, 0600), and its private key in the login keychain, readable without a prompt only by Workshop's own
// background process (keychainKey); nothing of it is sent anywhere but GitHub. The agent reads the App from GitHub
// each time it is judged: it answers, installed once, on the org, on selected repositories, with its own rights and no more.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Clock, realClock } from "../clock.ts";
import { CONNECT_WAIT_MS, type Fact } from "../../engine/index.ts";
import { say } from "../../copy/copy.ts";
import { NAME } from "../dev.ts";
import { keychainItem } from "../security.ts";
import { AppClient, apiCall, appName, bodyOf, conversionProblem, type GithubKey, type GithubSys, hookProblem, installationProblem, installationPage, installationsOf, installPage, publicProblem, runnerGroup } from "./github-app.ts";
import { type ListenEvent, serveOnce } from "./listen.ts";

export const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

export interface GithubRecord {
  org: string;
  appId: number;
  slug: string;
}

// The App's key in the login keychain, as a generic password the background process made: macOS lets only code
// signed as it is read it without asking, and nothing here asks (security.ts). Kept in memory once read.
export function keychainKey(item = keychainItem(`${NAME}-github-app`, "private-key", say("github.key-label"))): GithubKey {
  let known: { pem: string | undefined } | undefined;
  return {
    read: () => (known ??= { pem: item.read() }).pem,
    write(pem) {
      known = undefined;
      item.write(pem);
      known = { pem };
    },
    forget() {
      known = undefined;
      item.forget();
      known = { pem: undefined };
    },
  };
}

export type { GithubKey, GithubSys };
export const realGithubSys: GithubSys = { ...realClock, fetch: (url, init) => fetch(url, init), key: keychainKey() };
const quiet = { secret: () => {} };

export const githubDir = (support: string) => join(support, "github");

// The App's record and key, or undefined when GitHub isn't connected here, or why the key couldn't be read now.
// Up to rc.6 the key was a file beside the record (app.pem): it moves into the keychain the first time it is read,
// and the file goes. If the keychain won't keep it, the file stays and is used, and the move is tried at the next read.
export function readGithub(support: string, key: GithubKey): { rec: GithubRecord; pem: string } | { why: string } | undefined {
  let rec: GithubRecord;
  try {
    rec = JSON.parse(readFileSync(join(githubDir(support), "app.json"), "utf8")) as GithubRecord;
  } catch {
    return undefined;
  }
  if (!ORG.test(rec.org) || !Number.isSafeInteger(rec.appId) || typeof rec.slug !== "string") return undefined;
  const file = join(githubDir(support), "app.pem");
  let pem: string | undefined;
  try {
    pem = key.read();
  } catch (e) {
    return { why: say("github.key-unread", { why: (e as Error).message }) };
  }
  if (pem !== undefined) {
    rmSync(file, { force: true });
    return { rec, pem };
  }
  try {
    pem = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    key.write(pem);
    rmSync(file, { force: true });
  } catch {
    // Kept as it was: the file, until the keychain takes it.
  }
  return { rec, pem };
}

// The record, then the key. A key the keychain won't keep throws, and the record isn't written: the App isn't kept.
function writeGithub(support: string, key: GithubKey, rec: GithubRecord, pem: string): void {
  key.write(pem);
  const dir = githubDir(support);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(join(dir, "app.pem"), { force: true });
  writeFileSync(join(dir, "app.json.new"), `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  renameSync(join(dir, "app.json.new"), join(dir, "app.json"));
}

// What GitHub's answer says about the App, read fresh each time: nothing of an earlier answer is kept. open is the
// page that fixes it; remake, that only a new App will (its key is refused).
// blip: GitHub wasn't reached, or answered with a server error: a failure that may pass by itself, unlike an
// answer that says something is wrong.
export type GithubRead = { state: "done" | "waiting-on-you" | "failed"; detail: string; open?: string; remake?: true; blip?: true };

// GitHub busy or down for a moment (rate limited, a server error): tried again, not taken as an answer.
const passing = (status: number) => status === 429 || status >= 500;

// What GitHub jobs need from GitHub, read from GitHub's API each time it is judged (resumeNeeds: each minute, or
// when the person looks): the App answers, installed once on the org, on selected repositories that are there,
// not suspended, with its own rights. No webhook tells Workshop of a change, so this read is how it notices.
export async function proveGithub(sys: GithubSys, support: string): Promise<GithubRead> {
  const got = readGithub(support, sys.key);
  if (!got) return { state: "waiting-on-you", detail: say("need.github") };
  if ("why" in got) return { state: "failed", detail: got.why, blip: true };
  const { org, slug } = got.rec;
  const offline: GithubRead = { state: "failed", detail: say("github.offline"), blip: true };
  const odd = (status: number, what: string): GithubRead => ({ state: "failed", detail: say("github.odd", { status, slug, what }), ...(passing(status) ? { blip: true as const } : {}) });
  const refused: GithubRead = { state: "waiting-on-you", detail: say("github.refused", { slug }), remake: true };
  const app = new AppClient(sys, quiet, got.rec.appId, got.pem);
  const r = await app.installations().catch(() => undefined);
  if (!r) return offline;
  if (r.status === 401) return refused;
  const list = r.ok ? installationsOf(await bodyOf(r)) : undefined;
  if (!list) return odd(r.status, say("github.what-installations"));
  const one = installationProblem(list, { org, slug });
  if ("why" in one) return { state: "waiting-on-you", detail: say("github.problem", { slug, why: one.why }), ...(one.remake ? { remake: true } : {}), ...(one.where === "install" ? { open: installPage(slug) } : one.where && list[0] ? { open: installationPage(org, list[0].id) } : {}) };
  // Which repositories it reaches, and the runner group (runnerGroup), with a token that may do only that.
  const t = await app.call("POST", `/app/installations/${one.id}/access_tokens`, { permissions: { metadata: "read", organization_self_hosted_runners: "write" } }).catch(() => undefined);
  if (!t) return offline;
  if (t.status === 401 || t.status === 404) return refused;
  const token = ((await bodyOf(t)) as { token?: unknown } | undefined)?.token;
  if (!t.ok || typeof token !== "string") return odd(t.status, say("github.what-token"));
  const repos = await apiCall(sys, "GET", "/installation/repositories?per_page=1", token).catch(() => undefined);
  if (!repos) return offline;
  const n = repos.ok ? ((await bodyOf(repos)) as { total_count?: unknown } | undefined)?.total_count : undefined;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return odd(repos.status, say("github.what-repositories"));
  const page = installationPage(org, one.id);
  if (n === 0) return { state: "waiting-on-you", detail: say("github.no-repos", { slug, page }), open: page };
  const g = await runnerGroup(sys, token, org).catch(() => undefined);
  if (!g) return offline;
  if ("status" in g) return { state: "failed", detail: say("github.group-unread", { status: g.status, org }), ...(passing(g.status) ? { blip: true as const } : {}) };
  if ("why" in g) return { state: "waiting-on-you", detail: g.why, open: g.open };
  return { state: "done", detail: n === 1 ? say("github.done-one", { slug, org }) : say("github.done", { slug, org, n }) };
}

export interface ConnectDeps {
  sys: GithubSys;
  support: string;
  open(urlOrFile: string): void; // the browser, with /usr/bin/open
  clock?: Clock; // the page's own wait (listen.ts); the real clock unless a test says otherwise
  log?(line: string): void;
}

// What a connect reports to the engine (rows GH2-GH4).
export type ConnectFact = Extract<Fact, { type: "connect-back" | "connect-made" | "connect-failed" }>;
type Told = ConnectFact extends infer F ? (F extends unknown ? Omit<F, "attempt"> : never) : never;
export type Connector = (e: { org: string; attempt: number }, report: (f: ConnectFact) => void) => Promise<void>;

// Connect GitHub, in the agent, for the engine's connect-github effect: GitHub's page to make the App opens in the
// person's browser, and what comes back is checked, kept, and reported as facts. The engine holds the connect's
// state and its time; this only does it and says what happened. One at a time: a new connect stops the last, whose
// facts are dropped.
export function githubConnector(d: ConnectDeps): Connector {
  let live: { stop(): void } | undefined;
  return async ({ org, attempt }, report) => {
    live?.stop();
    const me = { stop: () => {} };
    live = me;
    const tell = (f: Told) => void (live === me && report({ ...f, attempt } as ConnectFact));
    // Again for the org it is connected to: GitHub is read again and the page that fixes it opens; a new App only
    // when GitHub refuses this one.
    const had = readGithub(d.support, d.sys.key);
    if (had && "rec" in had && had.rec.org.toLowerCase() === org.toLowerCase()) {
      const p = await proveGithub(d.sys, d.support);
      if (!p.remake) {
        if (p.open) d.open(p.open);
        return tell({ type: "connect-made", slug: had.rec.slug });
      }
    }
    const since = d.sys.now();
    const app = appName(org, randomBytes(2).toString("hex"));
    const got = await new Promise<ListenEvent>((resolve) => {
      // The page's token goes to the browser in a private file, never on open's command line.
      const s = serveOnce({ org, appName: app, state: randomBytes(32).toString("hex"), pageToken: randomBytes(32).toString("hex"), minutes: CONNECT_WAIT_MS / 60_000, open: true }, resolve, { opener: (f) => d.open(f), ...(d.clock ? { clock: d.clock } : {}) });
      me.stop = () => (s.stop(), resolve({ timeout: true }));
    });
    if (!("code" in got)) return tell({ type: "connect-failed", reason: "timeout" });
    tell({ type: "connect-back" });
    const res = await apiCall(d.sys, "POST", `/app-manifests/${encodeURIComponent(got.code)}/conversions`).catch(() => undefined);
    if (!res?.ok) return tell({ type: "connect-failed", reason: "unreachable", app, why: res ? say("connect.why-status", { status: res.status }) : say("connect.why-offline") });
    const conv = conversionProblem(await bodyOf(res), { org, since });
    if ("why" in conv) return tell(conv.owner ? { type: "connect-failed", reason: "wrong-account", app: conv.made ?? app, owner: conv.owner } : { type: "connect-failed", reason: "refused", app: conv.made ?? app, why: conv.why });
    const client = new AppClient(d.sys, quiet, conv.id, conv.pem);
    const hook = await client.call("GET", "/app/hook/config").catch(() => undefined);
    const why = (hook ? hookProblem(hook.status, await bodyOf(hook), org) : say("connect.why-offline")) ?? publicProblem((await apiCall(d.sys, "GET", `/apps/${conv.slug}`).catch(() => undefined))?.status ?? 0);
    if (why) return tell({ type: "connect-failed", reason: "refused", app: conv.slug, why });
    // A newer connect started meanwhile: this App isn't kept, and the newer one goes on.
    if (live !== me) return d.log?.(say("github.stale-connect", { slug: conv.slug }));
    try {
      writeGithub(d.support, d.sys.key, { org, appId: conv.id, slug: conv.slug }, conv.pem);
    } catch (e) {
      return tell({ type: "connect-failed", reason: "refused", app: conv.slug, why: say("github.key-not-kept", { why: (e as Error).message }) });
    }
    d.open(installPage(conv.slug));
    tell({ type: "connect-made", slug: conv.slug });
  };
}
