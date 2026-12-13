// A GitHub App made from a manifest and checked against GitHub's answers, and its calls to GitHub's API.
// github.ts runs the steps; listen.ts serves the page that hands the manifest to GitHub.
import { createPrivateKey, createSign } from "node:crypto";
import { say } from "../../copy/copy.ts";
import type { Clock } from "../clock.ts";
import { OLD_GROUP_NAME } from "../old-name.ts";

export const API = "https://api.github.com";
export const CALL_LIMIT_MS = 30_000;

// Where the App's private key is kept: the login keychain (github.ts keychainKey), a fake in tests. read: the key, or
// undefined when none is kept; it throws when the keychain couldn't say, so a failed read is never taken for no key.
export interface GithubKey {
  read(): string | undefined;
  write(pem: string): void;
  forget(): void;
}

// What the App's calls need of the machine: fetch, the clock for its JWT and limits, and where its key is kept.
export type GithubSys = Pick<Clock, "now" | "sleep" | "timeout"> & { fetch(url: string, init?: RequestInit): Promise<Response>; key: GithubKey };

// The App's rights, and nothing else: runners for the org, and the metadata read that comes with every App. It reads
// no repository's contents.
export const PERMISSIONS = { organization_self_hosted_runners: "write", metadata: "read" } as const;
// What an App made before v4.0.0-rc.6 has: Contents read too, which Workshop never used. It is refused, with a new
// App made in its place.
const OLD_PERMISSIONS = { ...PERMISSIONS, contents: "read" } as const;

export type Manifest = {
  name: string;
  url: string;
  hook_attributes: { url: string; active: false };
  redirect_url: string;
  public: false;
  default_permissions: Record<string, string>;
  default_events: [];
};

const NAME_MAX = 34;
const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");

// App names are unique on all of GitHub and kept until an App is deleted, so the random suffix is always there.
// Anyone can look an App's name up, so it never names the Mac.
export function appName(org: string, suffix: string): string {
  if (!/^[0-9a-f]{4}$/.test(suffix)) throw new Error(say("connect.bad-suffix"));
  const tail = `-runners-${suffix}`;
  return `${clean(org).slice(0, NAME_MAX - tail.length).replace(/-$/, "")}${tail}`;
}

// The hook's address: inert, and off. GitHub wants one in a manifest.
export const inertHook = (org: string) => `https://github.com/${org}`;

export function manifestFor(org: string, name: string, port: number): Manifest {
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) throw new Error(say("connect.not-port"));
  return {
    name,
    url: `https://github.com/${org}`,
    hook_attributes: { url: inertHook(org), active: false },
    redirect_url: `http://127.0.0.1:${port}/done`,
    public: false,
    default_permissions: { ...PERMISSIONS },
    default_events: [],
  };
}

const html = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const newAppUrl = (org: string, state: string) => `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(state)}`;

export function startPage(org: string, state: string, m: Manifest): string {
  // not copy: the page's markup; its words are said
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${html(say("connect.page-title"))}</title></head>
<body>
<form id="f" method="post" action="${html(newAppUrl(org, state))}">
<input type="hidden" name="manifest" value="${html(JSON.stringify(m))}">
<p>${html(say("connect.page-opening"))}</p>
<button type="submit">${html(say("connect.page-button"))}</button>
</form>
<script>document.getElementById("f").submit()</script>
</body></html>`;
}

// Nothing cached, no referrer, nothing framed; the page may only post its one form to github.com.
export function pageHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    // not copy: a header
    "Content-Security-Policy": "default-src 'none'; form-action https://github.com; script-src 'unsafe-inline'; frame-ancestors 'none'",
  };
}

export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const KEY_MAX = 20_000;
export const CODE = /^[A-Za-z0-9_-]{1,100}$/;

export type Conversion = { id: number; slug: string; pem: string };
// owner: the account GitHub made the App on, when that isn't the org.
export type Refused = { why: string; made?: string; owner?: string };

export const sameRights = (got: unknown, want: Record<string, string>) => {
  if (!got || typeof got !== "object" || Array.isArray(got)) return false;
  const g = got as Record<string, unknown>;
  return Object.keys(g).length === Object.keys(want).length && Object.entries(want).every(([k, v]) => g[k] === v);
};

export function keyProblem(pem: unknown): string | undefined {
  if (typeof pem !== "string" || pem.length === 0 || pem.length > KEY_MAX) return say("connect.no-key");
  try {
    createPrivateKey(pem);
  } catch {
    return say("connect.no-key");
  }
  return undefined;
}

export const RIGHTS_WORDS = say("connect.rights");

// Only the ID, slug and key are kept; the client and webhook secrets are never returned from here.
export function conversionProblem(raw: unknown, o: { org: string; since: number }): Refused | Conversion {
  const a = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const slug = typeof a.slug === "string" && SLUG.test(a.slug) ? a.slug : undefined;
  const no = (why: string): Refused => ({ why, ...(slug ? { made: slug } : {}) });
  if (!Number.isSafeInteger(a.id) || (a.id as number) <= 0 || !slug) return no(say("connect.no-app"));
  const created = typeof a.created_at === "string" ? Date.parse(a.created_at) : Number.NaN;
  if (!Number.isFinite(created) || created < o.since - 60_000) return no(say("connect.not-this"));
  const owner = a.owner && typeof a.owner === "object" ? (a.owner as Record<string, unknown>) : {};
  if (typeof owner.login !== "string" || owner.login.toLowerCase() !== o.org.toLowerCase() || owner.type !== "Organization") {
    const who = typeof owner.login === "string" ? owner.login.replace(/[^\x20-\x7e]/g, "").slice(0, 40) : say("connect.no-one");
    return { ...no(say("connect.other-owner", { owner: who, org: o.org })), owner: who };
  }
  if (!sameRights(a.permissions, PERMISSIONS)) return no(say("connect.other-rights", { rights: RIGHTS_WORDS }));
  if (!Array.isArray(a.events) || a.events.length) return no(say("connect.events"));
  // GitHub's App object has no public field (its OpenAPI description, integration). A field that says
  // so is refused; anything else is settled by publicProblem.
  if (a.public === true) return no(say("connect.public"));
  const k = keyProblem(a.pem);
  if (k) return no(k);
  return { id: a.id as number, slug, pem: a.pem as string };
}

// Whether the App is private, by the one sign GitHub gives: a public App's page in the API answers
// anyone, with no token (GET /apps/<slug>), and a private App's answers 404. Only that 404 passes.
export function publicProblem(status: number): string | undefined {
  if (status === 404) return undefined;
  if (status === 200) return say("connect.public-read");
  return say("connect.private-unsaid", { why: status ? say("connect.it-answered", { status }) : say("connect.unreached") });
}

// The App's webhook, as GET /app/hook/config answers with the App's JWT: no hook (404), an empty
// address, or the inert address the manifest set inactive. Anything else could send the App's events
// somewhere, so it is refused.
export function hookProblem(status: number, body: unknown, org: string): string | undefined {
  if (status === 404) return undefined;
  if (status !== 200) return say("connect.hook-status", { status });
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const url = b.url;
  if (url === undefined || url === null || url === "" || url === inertHook(org)) return undefined;
  return say("connect.webhook");
}

export type Installation = { id: number; account: string; accountType: string; selection: string; permissions: Record<string, unknown>; suspended: boolean };

export function installationsOf(raw: unknown): Installation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Installation[] = [];
  for (const i of raw) {
    if (!i || typeof i !== "object") return undefined;
    const r = i as Record<string, unknown>;
    const acc = (r.account && typeof r.account === "object" ? r.account : {}) as Record<string, unknown>;
    if (!Number.isSafeInteger(r.id) || (r.id as number) <= 0) return undefined;
    out.push({
      id: r.id as number,
      account: typeof acc.login === "string" ? acc.login : "",
      accountType: typeof r.target_type === "string" ? r.target_type : typeof acc.type === "string" ? acc.type : "",
      selection: typeof r.repository_selection === "string" ? r.repository_selection : "",
      permissions: r.permissions && typeof r.permissions === "object" && !Array.isArray(r.permissions) ? (r.permissions as Record<string, unknown>) : {},
      suspended: r.suspended_at !== undefined && r.suspended_at !== null,
    });
  }
  return out;
}

// grew: the App reaches more than it should, so its key is never used. waiting: not installed yet, or waiting for the admin's click.
// remake: only a new App will do (one made by an earlier workshop, with more rights than Workshop needs).
export type InstallFail = { why: string; grew: boolean; waiting?: true; where?: "install" | "permissions" | "configure"; remake?: true };

export function installationProblem(list: Installation[], o: { org: string; slug: string }): InstallFail | Installation {
  if (list.length === 0) return { why: say("connect.not-installed", { org: o.org, url: installPage(o.slug) }), grew: false, waiting: true, where: "install" };
  if (list.length !== 1) return { why: say("connect.installed-many", { n: list.length, org: o.org }), grew: true };
  const one = list[0]!;
  if (one.account.toLowerCase() !== o.org.toLowerCase() || (one.accountType !== "" && one.accountType !== "Organization")) {
    return { why: say("connect.installed-elsewhere", { account: one.account.replace(/[^\x20-\x7e]/g, "").slice(0, 40) || say("connect.an-account"), org: o.org }), grew: true };
  }
  const page = installationPage(o.org, one.id);
  if (one.selection !== "selected") return { why: say("connect.all-repos", { url: page }), grew: true, where: "configure" };
  if (one.suspended) return { why: say("connect.suspended", { org: o.org, url: page }), grew: false, where: "configure" };
  const want: Record<string, string> = PERMISSIONS;
  if (sameRights(one.permissions, OLD_PERMISSIONS)) return { why: say("github.old-rights", { slug: o.slug, org: o.org, url: appDeletePage(o.org, o.slug) }), grew: true, remake: true };
  if (!sameRights(one.permissions, want)) {
    const more = Object.keys(one.permissions).some((k) => want[k] !== one.permissions[k]);
    if (more) return { why: say("connect.install-rights", { rights: RIGHTS_WORDS }), grew: true };
    return { why: say("connect.install-lacks", { rights: RIGHTS_WORDS, url: page }), grew: false, waiting: true, where: "configure" };
  }
  return one;
}

// The App's own settings page whose Delete GitHub App button removes it (Remove names it too).
export const appDeletePage = (org: string, slug: string) => `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/${encodeURIComponent(slug)}/advanced`;

// The org's runner group Workshop's runners join: its own, "workshop", made with public repositories turned off. An
// org whose plan has only the Default group uses that one. Either way, a group that lets public repositories use
// its runners is refused: a stranger's fork could then send its jobs here.
export const GROUP_NAME = "workshop";
export type RunnerGroup = { id: number; name: string; isDefault: boolean; allowsPublic: boolean };
export function groupsOf(raw: unknown): RunnerGroup[] | undefined {
  const list = raw && typeof raw === "object" ? (raw as { runner_groups?: unknown }).runner_groups : undefined;
  if (!Array.isArray(list)) return undefined;
  const out: RunnerGroup[] = [];
  for (const g of list) {
    const r = (g && typeof g === "object" ? g : {}) as Record<string, unknown>;
    if (!Number.isSafeInteger(r.id) || (r.id as number) <= 0 || typeof r.name !== "string") return undefined;
    // Unsaid counts as allowed: only GitHub's own false lets runners in.
    out.push({ id: r.id as number, name: r.name, isDefault: r.default === true, allowsPublic: r.allows_public_repositories !== false });
  }
  return out;
}
export const groupPage = (org: string, id: number) => `https://github.com/organizations/${encodeURIComponent(org)}/settings/actions/runner-groups/${id}`;
export const groupProblem = (g: RunnerGroup, org: string): string | undefined => (g.allowsPublic ? say("github.group-public", { group: g.name, org, url: groupPage(org, g.id) }) : undefined);

// The group to register runners in, made if it isn't there yet, read with an installation token. why: refused
// (public repositories allowed); status: GitHub's odd answer, to try again.
export async function runnerGroup(sys: Pick<GithubSys, "fetch" | "timeout">, token: string, org: string): Promise<RunnerGroup | { why: string; open: string } | { status: number }> {
  const path = `/orgs/${encodeURIComponent(org)}/actions/runner-groups`;
  const r = await apiCall(sys, "GET", `${path}?per_page=100`, token);
  const list = r.ok ? groupsOf(await bodyOf(r)) : undefined;
  if (!list) return { status: r.status };
  let g = list.find((x) => x.name === GROUP_NAME && !x.isDefault);
  // TEMPORARY, the rename release only (old-name.ts): the old name's group is renamed, keeping its settings.
  const old = g ? undefined : list.find((x) => x.name === OLD_GROUP_NAME && !x.isDefault);
  if (old && (await apiCall(sys, "PATCH", `${path}/${old.id}`, token, { name: GROUP_NAME })).ok) g = { ...old, name: GROUP_NAME };
  if (!g) {
    const made = await apiCall(sys, "POST", path, token, { name: GROUP_NAME, visibility: "all", allows_public_repositories: false });
    const one = made.status === 201 ? groupsOf({ runner_groups: [await bodyOf(made)] })?.[0] : undefined;
    // A plan without runner groups (GitHub Free) refuses: the Default group it is, if it keeps public repositories out.
    g = one ?? list.find((x) => x.isDefault);
  }
  if (!g) return { status: r.status };
  const why = groupProblem(g, org);
  return why ? { why, open: groupPage(org, g.id) } : g;
}

export const installPage = (slug: string) => `https://github.com/apps/${slug}/installations/new`;
// The installation's own settings on GitHub: its repositories, its permissions to approve, suspend.
export const installationPage = (org: string, id: number) => `https://github.com/organizations/${encodeURIComponent(org)}/settings/installations/${id}`;

function b64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

// An App JWT, RS256, valid for nine minutes and backdated one (GitHub's advice
// for clock drift). GitHub's downloaded key is PKCS#1, which Node's crypto reads.
export function appJwt(appId: number, pem: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const sign = createSign("RSA-SHA256");
  sign.update(`${head}.${body}`);
  const sig = sign.sign(createPrivateKey(pem)).toString("base64url");
  return `${head}.${body}.${sig}`;
}

// One call to the API with a limit, no redirect followed, and the version header. Throws only when
// GitHub can't be reached; every answer, a refusal too, is returned.
export async function apiCall(sys: Pick<GithubSys, "fetch" | "timeout">, method: string, path: string, auth?: string, body?: unknown): Promise<Response> {
  return sys.fetch(API + path, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "workshop",
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}), // not copy: a header
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: sys.timeout(CALL_LIMIT_MS),
  });
}

export const bodyOf = async (r: Response): Promise<unknown> => r.json().catch(() => undefined);

// GitHub as the App itself, with a fresh JWT for each call.
export class AppClient {
  constructor(
    private sys: Pick<GithubSys, "fetch" | "timeout" | "now">,
    private log: { secret(s: string): void },
    readonly appId: number,
    private pem: string,
  ) {}

  private jwt(): string {
    const j = appJwt(this.appId, this.pem, this.sys.now());
    this.log.secret(j);
    return j;
  }

  call(method: string, path: string, body?: unknown): Promise<Response> {
    return apiCall(this.sys, method, path, this.jwt(), body);
  }

  installations(): Promise<Response> {
    return this.call("GET", "/app/installations?per_page=100");
  }
}
