// GitHub jobs: the box's GitHub App (setup/github.ts) registers each warm VM as a one-job, just-in-time
// self-hosted runner on its org, and deletes it once the VM ends. The VM executor asks through RunnerHub;
// keepWarm asks the engine for one warm VM of each kind while GitHub jobs are offered.
import type { Log } from "./diagnose.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CheckId, type Fact, type Model, warmUnwanted } from "../engine/index.ts";
import { EMBEDDED } from "./embedded.ts";
import { type Fetch, get } from "./fetch.ts";
import { say } from "../copy/copy.ts";
import { AppClient, apiCall, bodyOf, type GithubSys, installationProblem, installationsOf, runnerGroup } from "./setup/github-app.ts";
import { readGithub } from "./setup/github.ts";
import { type Pin, toolsDir } from "./setup/tart.ts";
import { IMAGES, sha256 } from "./work/order.ts";
import { type RunnerHub, warmName } from "./work/vm.ts";
import { OLD_LABEL, OLD_NO_SECRETS_LABEL } from "./old-name.ts";

type Os = "macos" | "linux";

// Cirrus Labs' public images (the same family the VM jobs use), pinned by digest (order.ts), and what each warm
// VM holds while it waits. A runner VM holds the job's secrets, so it never runs a moving tag.
export const RUNNER_IMAGE: Record<Os, string> = { linux: IMAGES.linux.image, macos: IMAGES.macosXcode.image };
export const RUNNER_MEMORY_GB: Record<Os, number> = { linux: 4, macos: 8 };
// Workflows pick Workshop's runners by label. A box set to take no secrets registers under its own label, so a
// workflow that holds secrets and asks for "workshop" never lands there.
export const LABEL = "workshop";
export const NO_SECRETS_LABEL = "workshop-no-secrets";
export const PROBE_EVERY_MS = 5 * 60_000;
// A warm VM that ended without a job isn't replaced for this long, so a bad image or a refusing GitHub isn't retried every turn.
export const WARM_AGAIN_MS = 60_000;

const PINS = JSON.parse(EMBEDDED["versions.json"]) as { runner: Pin; runnerLinux: Pin };
export const RUNNER_PIN: Record<Os, Pin> = { macos: PINS.runner, linux: PINS.runnerLinux };
export const RUNNER_MAX = 400_000_000;
export const runnerTarball = (support: string, os: Os, pin: Pin = RUNNER_PIN[os]) => join(toolsDir(support), `actions-runner-${os}-${pin.version}.tar.gz`);


// The pinned actions runner for each kind, downloaded from GitHub's own release and checked by hash, kept in
// Workshop's tools folder. Idempotent: a copy already here with the right hash is kept.
export async function ensureRunners(d: { fetch: Fetch; support: string; pins?: Record<Os, Pin> }): Promise<{ ok: true } | { ok: false; why: string }> {
  const pins = d.pins ?? RUNNER_PIN;
  mkdirSync(toolsDir(d.support), { recursive: true, mode: 0o700 });
  for (const os of ["linux", "macos"] as const) {
    const pin = pins[os];
    const file = runnerTarball(d.support, os, pin);
    if (existsSync(file) && sha256(readFileSync(file)) === pin.sha256) continue;
    const g = await get(d.fetch, pin.url, RUNNER_MAX, 900_000);
    if (!g.ok) return { ok: false, why: say("github.runner-offline", { version: pin.version, why: g.why }) };
    if (sha256(g.value) !== pin.sha256) return { ok: false, why: say("github.runner-mismatch", { version: pin.version }) };
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, g.value, { mode: 0o600 });
    renameSync(tmp, file);
  }
  return { ok: true };
}

export interface HubDeps {
  sys: GithubSys;
  support: string; // ~/Library/Application Support/workshop: the App's record and key, and the tools
  log: Log;
}

// The App's calls for runners. A refused key or a missing installation raises the github check (Needs you:
// Reconnect GitHub); a later call that works clears it.
export class GithubHub implements RunnerHub {
  private token?: { value: string; until: number; group?: number };
  private broken?: string;
  private probedAt = 0;
  private quietUntil: Partial<Record<Os, number>> = {};
  constructor(private d: HubDeps) {}

  warmEnded(kind: Os): void {
    this.quietUntil[kind] = this.d.sys.now() + WARM_AGAIN_MS;
  }

  // The kinds a new warm VM may start for now.
  kinds(): Os[] {
    return (["linux", "macos"] as const).filter((k) => (this.quietUntil[k] ?? 0) <= this.d.sys.now());
  }

  image = (k: Os) => RUNNER_IMAGE[k];
  memoryGB = (k: Os) => RUNNER_MEMORY_GB[k];
  tarball = (k: Os) => runnerTarball(this.d.support, k);

  // Connected, with both runners here: only then is a warm VM worth starting.
  ready(): boolean {
    return !!readGithub(this.d.support, this.d.sys.key) && (["linux", "macos"] as const).every((k) => existsSync(this.tarball(k)));
  }

  failing(): CheckId[] {
    return this.broken ? ["github"] : [];
  }

  // While the check fails nothing asks GitHub, so it is asked again every 5 min, to clear once reconnected.
  async probe(): Promise<void> {
    if (!this.broken || this.d.sys.now() - this.probedAt < PROBE_EVERY_MS) return;
    this.probedAt = this.d.sys.now();
    await this.installationToken().catch((e) => this.d.log(`GitHub: ${(e as Error).message}`, "warn"));
  }

  // GitHub's installation read well just now (proveGithub): a raised check is proved again at once, not in 5 min.
  async recheck(): Promise<void> {
    if (!this.broken) return;
    this.probedAt = 0;
    await this.probe();
  }

  private fail(why: string): Error {
    if (this.broken !== why) this.d.log(say("github.needs-you", { why }), "warn");
    this.broken = why;
    this.probedAt = this.d.sys.now();
    this.token = undefined;
    return new Error(why);
  }

  private async installationToken(): Promise<{ token: string; org: string }> {
    const got = readGithub(this.d.support, this.d.sys.key);
    if (!got) throw this.fail(say("need.github"));
    if ("why" in got) throw new Error(got.why);
    const { org, slug } = got.rec;
    if (this.token && this.token.until > this.d.sys.now()) return { token: this.token.value, org };
    const app = new AppClient(this.d.sys, { secret: () => {} }, got.rec.appId, got.pem);
    const r = await app.installations();
    if (r.status === 401) throw this.fail(say("github.key-refused", { slug }));
    const list = r.ok ? installationsOf(await bodyOf(r)) : undefined;
    if (!list) throw new Error(say("github.answered-installations", { status: r.status, slug }));
    const one = installationProblem(list, { org, slug });
    if ("why" in one) throw this.fail(`${slug}: ${one.why}`);
    const t = await app.call("POST", `/app/installations/${one.id}/access_tokens`);
    const b = (await bodyOf(t)) as { token?: unknown; expires_at?: unknown } | undefined;
    if (t.status === 401 || t.status === 404) throw this.fail(say("github.installation-refused", { slug, org }));
    if (!t.ok || typeof b?.token !== "string") throw new Error(say("github.answered-token", { status: t.status }));
    const expires = typeof b.expires_at === "string" ? Date.parse(b.expires_at) : Number.NaN;
    // Used until 5 min before it expires (an hour after it was made).
    this.token = { value: b.token, until: (Number.isFinite(expires) ? expires : this.d.sys.now() + 3_600_000) - 5 * 60_000 };
    if (this.broken) this.d.log(say("github.answers-again"));
    this.broken = undefined;
    return { token: b.token, org };
  }

  private async orgCall(method: string, path: (org: string) => string, body?: unknown): Promise<Response> {
    const { token, org } = await this.installationToken();
    return apiCall(this.d.sys, method, path(encodeURIComponent(org)), token, body);
  }

  // The runner group, read (and made if missing) once per installation token: one that lets public repositories
  // in raises the github check, and no runner registers.
  private async group(): Promise<number> {
    const { token, org } = await this.installationToken();
    if (this.token?.group !== undefined) return this.token.group;
    const g = await runnerGroup(this.d.sys, token, org);
    if ("why" in g) throw this.fail(g.why);
    if ("status" in g) throw new Error(say("github.group-unread", { status: g.status, org }));
    if (this.token) this.token.group = g.id;
    return g.id;
  }

  async jit(vm: string, kind: Os, noSecrets: boolean): Promise<{ encoded: string; runnerId: number }> {
    const labels = ["self-hosted", kind === "linux" ? "Linux" : "macOS", "ARM64", ...(noSecrets ? [NO_SECRETS_LABEL, OLD_NO_SECRETS_LABEL] : [LABEL, OLD_LABEL])]; // OLD_…: the rename release only (old-name.ts)
    const group = await this.group();
    const r = await this.orgCall("POST", (org) => `/orgs/${org}/actions/runners/generate-jitconfig`, { name: vm, runner_group_id: group, labels, work_folder: "_work" });
    const b = (await bodyOf(r)) as { encoded_jit_config?: unknown; runner?: { id?: unknown } } | undefined;
    if (r.status !== 201 || typeof b?.encoded_jit_config !== "string" || !Number.isSafeInteger(b.runner?.id)) throw new Error(say("github.answered-runner", { status: r.status }));
    return { encoded: b.encoded_jit_config, runnerId: b.runner!.id as number };
  }

  // Whether GitHub has let the runner go: deleted (a one-job runner goes once its job ends) or offline, which is how
  // GitHub ends a job whose runner stopped answering. undefined when GitHub couldn't say.
  async runnerGone(id: number): Promise<boolean | undefined> {
    const r = await this.orgCall("GET", (org) => `/orgs/${org}/actions/runners/${id}`).catch(() => undefined);
    if (!r) return undefined;
    if (r.status === 404) return true;
    const b = r.ok ? ((await bodyOf(r)) as { status?: unknown } | undefined) : undefined;
    return typeof b?.status === "string" ? b.status === "offline" : undefined;
  }

  // true once the runner is gone from GitHub, whether this deleted it or it was gone already.
  async deleteRunner(id: number): Promise<boolean> {
    const r = await this.orgCall("DELETE", (org) => `/orgs/${org}/actions/runners/${id}`);
    return r.status === 204 || r.status === 404;
  }
}

// One warm VM of each kind waits for GitHub while the box offers GitHub jobs and its connection is proved
// (warmUnwanted, the engine's own rule). The engine judges each ask (room, pause, checks, update) and refuses
// what can't start.
export function keepWarm(m: Model, hub: Pick<GithubHub, "ready" | "memoryGB" | "kinds">, name: () => string = warmName): Fact[] {
  if (warmUnwanted(m) || !hub.ready()) return [];
  const have = new Set(Object.values(m.warm).map((w) => w.kind));
  return hub.kinds().filter((k) => !have.has(k)).map((kind) => ({ type: "warm-wanted", vm: name(), kind, memoryGB: hub.memoryGB(kind) }));
}
