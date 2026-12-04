// Setup's GitHub step: one GitHub App for this Mac, made from a manifest in the person's own browser and
// installed by them on their org, with the code taskbox's v3 connect uses (src/connect.ts, src/listen.ts,
// src/github.ts). The App's key stays in the user's own taskbox folder (0700, the key 0600); nothing of it is
// sent anywhere but GitHub. The agent proves it at each setup pass: the App answers, installed once, on the
// org, on selected repositories, with its own rights and no more.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appName, conversionProblem, hookProblem, installationProblem, installationsOf, installPage, publicProblem } from "../../connect.ts";
import { AppClient, apiCall, bodyOf } from "../../github.ts";
import { type ListenEvent, serveOnce } from "../../listen.ts";
import type { Sys } from "../../sys.ts";

export const ROLE = "runner" as const;
export const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export const WAIT_MS = 10 * 60_000;
export const POLL_MS = 5_000;

export interface GithubRecord {
  org: string;
  appId: number;
  slug: string;
}

export type GithubSys = Pick<Sys, "fetch" | "timeout" | "now" | "sleep">;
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

// The step's state: done once the App is installed as it should be.
export async function proveGithub(sys: GithubSys, support: string): Promise<{ state: "done" | "waiting-on-you" | "failed"; detail: string }> {
  const got = readGithub(support);
  if (!got) return { state: "waiting-on-you", detail: "Connect GitHub: taskbox connect github ORG" };
  const app = new AppClient(sys, quiet, got.rec.appId, got.pem);
  const r = await app.installations().catch(() => undefined);
  if (!r) return { state: "failed", detail: "GitHub couldn't be reached: check the internet connection, then run taskbox setup again" };
  if (r.status === 401) return { state: "waiting-on-you", detail: `GitHub refuses ${got.rec.slug}'s key (deleted, or its key revoked): Reconnect GitHub with taskbox connect github ${got.rec.org}` };
  const list = r.ok ? installationsOf(await bodyOf(r)) : undefined;
  if (!list) return { state: "failed", detail: `GitHub answered ${r.status} for ${got.rec.slug}'s installations: run taskbox setup again` };
  const one = installationProblem(list, { role: ROLE, org: got.rec.org });
  if ("why" in one) return { state: "waiting-on-you", detail: `${got.rec.slug}: ${one.why}. Open ${installPage(got.rec.slug)}` };
  return { state: "done", detail: `GitHub: ${got.rec.slug} on ${got.rec.org}` };
}

export interface ConnectDeps {
  sys: GithubSys;
  support: string;
  mac: string; // this Mac's name, for the App's name
  open(url: string): void; // the browser, with /usr/bin/open
  say(line: string): void;
}

// taskbox connect github ORG, at the Mac: the person's browser makes the App and installs it.
export async function connectGithub(d: ConnectDeps, org: string): Promise<boolean> {
  if (!ORG.test(org)) return d.say(`${org} isn't a GitHub organisation name`), false;
  const since = d.sys.now();
  const state = randomBytes(32).toString("hex");
  const pageToken = randomBytes(32).toString("hex");
  const name = appName(org, d.mac, ROLE, randomBytes(2).toString("hex"));
  const code = await new Promise<ListenEvent>((resolve) => {
    let port = 0;
    serveOnce({ role: ROLE, org, appName: name, state, pageToken, minutes: 10, watch: process.pid }, (e) => {
      if ("port" in e) {
        port = e.port;
        d.say(`You need to be an owner of ${org}. Your browser opens GitHub to make ${name}: click Create GitHub App. Waiting up to 10 minutes.`);
        d.open(`http://127.0.0.1:${port}/start/${pageToken}`);
      } else resolve(e);
    });
  });
  if (!("code" in code)) return d.say("GitHub didn't send the App back within 10 minutes. Run taskbox connect github again."), false;
  const res = await apiCall(d.sys, "POST", `/app-manifests/${encodeURIComponent(code.code)}/conversions`).catch(() => undefined);
  if (!res?.ok) return d.say(`GitHub didn't hand over the App (${res ? `it answered ${res.status}` : "it couldn't be reached"}). If ${name} is listed in ${org}'s GitHub Apps, delete it there, then run taskbox connect github again.`), false;
  const conv = conversionProblem(await bodyOf(res), { role: ROLE, org, since });
  if ("why" in conv) return d.say(`GitHub made an App taskbox won't use: ${conv.why}. Nothing was kept.`), false;
  const app = new AppClient(d.sys, quiet, conv.id, conv.pem);
  const hook = await app.call("GET", "/app/hook/config").catch(() => undefined);
  const why = (hook ? hookProblem(hook.status, await bodyOf(hook), org) : "GitHub couldn't be reached") ?? publicProblem((await apiCall(d.sys, "GET", `/apps/${conv.slug}`).catch(() => undefined))?.status ?? 0);
  if (why) return d.say(`${conv.slug} won't be used: ${why}. Delete it in ${org}'s GitHub Apps, then run taskbox connect github again.`), false;
  writeGithub(d.support, { org, appId: conv.id, slug: conv.slug }, conv.pem);
  d.say(`Made ${conv.slug}. On the next page choose Only select repositories, pick the repositories whose jobs this Mac runs, and click Install.`);
  d.open(installPage(conv.slug));
  const until = d.sys.now() + WAIT_MS;
  for (;;) {
    const p = await proveGithub(d.sys, d.support);
    if (p.state === "done") return d.say(`Connected: ${p.detail}.`), true;
    if (d.sys.now() >= until) return d.say(`Not connected yet: ${p.detail}. Run taskbox setup once it is installed.`), false;
    await d.sys.sleep(POLL_MS);
  }
}

export const githubConnected = (support: string) => existsSync(join(githubDir(support), "app.json"));
