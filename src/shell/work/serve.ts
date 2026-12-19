// Services: a short-lived server reached from outside. Each runs in a fresh Linux VM behind Softnet, never on
// the box, with its way out (cloudflared) beside it in the same VM, connecting outbound only. The VM executor
// boots, stops and deletes the VM; this file puts the code in, starts the server and the tunnel, and checks the
// URL from outside before the engine may call it live, then keeps checking. The token of a named tunnel goes
// in on stdin, never as an argument, and is never written to disk. The server and its code are a guest user's
// of their own, with no sudo; cloudflared runs as admin, so the server can't read the token from it.
import { rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { say } from "../../copy/copy.ts";
import { sizeText, SOURCE_MAX } from "../limits.ts";
import type { Service } from "../../engine/index.ts";
import type { ExecutorCtx, Payload } from "../effects.ts";
import type { WorkDeps } from "./deps.ts";
import { EMBEDDED } from "../embedded.ts";
import { appendLog, freshFolder } from "./folder.ts";
import { OWN_VM } from "./guard.ts";
import { imageProblem, serveFolderProblem } from "./order.ts";
import { exportsOf, launchArgv, STARTED } from "./launch.ts";
import { type Child, exitText, type Procs } from "./proc.ts";
import { GUEST, type VmExecutor, type VmRun } from "./vm.ts";

// cloudflared, from Cloudflare's own release, pinned by hash in versions.json and fetched inside the VM: never
// bundled, never on the box. Apple silicon VMs are arm64.
export const CLOUDFLARED = (JSON.parse(EMBEDDED["versions.json"]) as { cloudflared: { version: string; url: string; sha256: string } }).cloudflared;
export const FIRST_CHECK_EVERY_MS = 2_000; // until the URL answers from outside
export const CHECK_EVERY_MS = 30_000; // after that: four misses in a row and the engine fails it (SV8)
export const URL_WAIT_MS = 60_000; // a quick tunnel prints its URL within this

const HOME = "/home/admin"; // GUEST.linux.home: vm.ts imports this file, so its values aren't read at load
const TOOLS = `${HOME}/.taskbox`;
export const SERVER_USER = "taskbox-server";
const WORK = `/home/${SERVER_USER}/work`;
const AS_SERVER = ["/usr/bin/sudo", "-n", "-H", "-u", SERVER_USER, "--"];
const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };
const REF = /^[A-Za-z0-9._/-]{1,200}$/;
const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

// What a service runs, beside the engine's record: the image, the code, the server's command.
export interface ServeOrder {
  image: string;
  // A folder on this Mac, or a public git repo at a commit, branch or tag (fetched inside the VM).
  source?: { dir: string } | { repo: string; ref: string };
  // Default: python3's static file server on the port, serving the code.
  command?: string[];
  token?: string; // added by the agent from memory, for a named tunnel
}

export function serveOrderOf(p: Payload | undefined): ServeOrder | string {
  if (!p) return say("service.no-order");
  const extra = Object.keys(p).find((k) => !["image", "source", "command", "token"].includes(k));
  if (extra) return say("service.unknown-field", { field: extra });
  if (typeof p.image !== "string" || !p.image) return say("service.needs-image");
  const bad = imageProblem(p.image);
  if (bad) return bad;
  const s = p.source as Record<string, unknown> | undefined;
  if (s !== undefined) {
    if (!s || typeof s !== "object") return say("service.source-shape");
    if ("dir" in s) {
      if (typeof s.dir !== "string" || !s.dir.startsWith("/") || Object.keys(s).length !== 1) return say("service.full-path");
      const wide = serveFolderProblem(s.dir, homedir());
      if (wide) return wide;
    } else if (typeof s.repo !== "string" || !/^https:\/\/[^\s'"]+$/.test(s.repo) || typeof s.ref !== "string" || !REF.test(s.ref) || s.ref.startsWith("-")) {
      return say("service.repo-shape");
    }
  }
  if (p.command !== undefined && !(Array.isArray(p.command) && p.command.length && p.command.every((a) => typeof a === "string" && !a.includes("\0")))) return say("service.command-words");
  if (p.token !== undefined && typeof p.token !== "string") return say("service.token-text");
  return p as unknown as ServeOrder;
}

// The check from outside: the URL's name resolved through Cloudflare's DNS over HTTPS (this Mac's own resolver
// can cache the miss of a brand-new name for about 40 s), then one HTTPS request to that address. It passes when
// the server answered: any status but Cloudflare's own "origin unreachable" ones. "offline": the check couldn't
// leave this Mac (Cloudflare's DNS itself didn't answer), so it says nothing about the URL.
export type OutsideCheck = "pass" | "fail" | "offline";
export async function outsideCheck(p: Procs, url: string): Promise<OutsideCheck> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return "fail";
  }
  const dns = await p.run({ argv: ["/usr/bin/curl", "-sS", "--max-time", "5", "-H", "accept: application/dns-json", `https://1.1.1.1/dns-query?name=${host}&type=A`], env: SYS_ENV, timeoutMs: 10_000 });
  if (!dns.ok) return "offline";
  let ip: string | undefined;
  try {
    ip = (JSON.parse(dns.stdout) as { Answer?: { type: number; data: string }[] }).Answer?.find((a) => a.type === 1 && /^[0-9.]+$/.test(a.data))?.data;
  } catch {
    return "fail";
  }
  if (!ip) return "fail";
  const r = await p.run({ argv: ["/usr/bin/curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10", "--resolve", `${host}:443:${ip}`, url], env: SYS_ENV, timeoutMs: 15_000 });
  const code = Number(r.stdout.trim());
  return code >= 100 && code < 600 && ![502, 504, 530].includes(code) ? "pass" : "fail";
}

export class Services {
  constructor(
    private x: VmExecutor,
    private d: WorkDeps,
  ) {}

  start(id: string, vm: string, ctx: ExecutorCtx): Promise<void> {
    const run: VmRun = { vm, ctx, kind: "linux", service: id, booted: false, ended: false, cleaning: false, stops: [] };
    this.x.runs.set(vm, run);
    run.starting = this.begin(run).catch((e) => this.failed(run, say("job.cant-start", { why: (e as Error).message })));
    return run.starting;
  }

  private failed(run: VmRun, reason: string): void {
    this.x.note(run, reason);
    if (run.cleaning) return;
    run.cleaning = true; // nothing more starts; close-service comes next
    run.ctx.report({ type: "service-start-failed", id: run.service!, reason });
  }

  // Its VM, server or tunnel ended by itself: lost, never closed.
  lost(run: VmRun, reason: "vm" | "server" | "tunnel"): void {
    if (run.cleaning) return;
    for (const s of run.stops.splice(0)) s();
    const state = run.ctx.service(run.service!)?.state;
    if (state === "starting" || state === "live") run.ctx.report({ type: "service-lost", id: run.service!, reason });
  }

  private async begin(run: VmRun): Promise<void> {
    const { ctx } = run;
    const id = run.service!;
    const s = ctx.service(id);
    if (!s || s.vm !== run.vm || !OWN_VM.test(run.vm)) return this.failed(run, say("service.not-here"));
    const o = serveOrderOf(ctx.payload(id));
    if (typeof o === "string") return this.failed(run, o);
    const bad = this.problem(s, o, ctx);
    if (bad) return this.failed(run, bad);
    const no = await this.d.guard.room(run.vm, { kind: "linux", memoryGB: s.memoryGB, vm: run.vm });
    if (no) {
      this.x.runs.delete(run.vm);
      return this.failed(run, say("service.no-room", { why: no }));
    }
    const t0 = this.d.procs.now();
    try {
      run.f = freshFolder(ctx.dir(id));
      const why = (await this.x.bootVm(run, o.image, s.memoryGB)) ?? (run.cleaning ? undefined : await this.codeIn(run, o)) ?? (run.cleaning ? undefined : await this.fetchTunnel(run));
      if (why) return this.failed(run, why);
      if (run.cleaning) return;
      this.x.note(run, say("service.vm-up", { version: CLOUDFLARED.version, secs: ((this.d.procs.now() - t0) / 1000).toFixed(1) }));
      const server = await this.launch(run, "server", [...AS_SERVER, ...GUEST.linux.login], o.command ?? ["python3", "-m", "http.server", String(s.port), "--bind", "127.0.0.1"], { TASKBOX_WORK: WORK, PORT: String(s.port) });
      if (typeof server === "string") return this.failed(run, server);
      let url: string | undefined = s.exit === "cloudflare-named" ? `https://${s.domain}` : undefined;
      let found: (u: string) => void = () => {};
      const seen = new Promise<string>((r) => (found = r));
      const tunnel = await this.launch(run, "tunnel", GUEST.linux.login, [`${TOOLS}/cloudflared`, "tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${s.port}`, ...(s.exit === "cloudflare-named" ? ["run"] : [])], {
        TASKBOX_WORK: TOOLS,
        ...(s.exit === "cloudflare-named" && o.token ? { TUNNEL_TOKEN: o.token } : {}),
      }, (l) => {
        const m = QUICK_URL.exec(l);
        if (m) found(m[0]);
      });
      if (typeof tunnel === "string") return this.failed(run, tunnel);
      if (!url) {
        const gaveUp = new Promise<undefined>((r) => run.stops.push(this.d.procs.after(URL_WAIT_MS, () => r(undefined))));
        const ended = run.tunnel!.exited.then(() => undefined);
        url = await Promise.race([seen, gaveUp, ended]);
        if (run.cleaning) return;
        if (!url) return this.failed(run, say("service.no-url"));
      }
      this.watch(run, url, t0);
    } finally {
      this.d.guard.release(run.vm);
    }
  }

  private problem(s: Service, o: ServeOrder, ctx: ExecutorCtx): string | undefined {
    if (s.token && (s.noSecrets || this.d.noSecrets())) return say("service.token-secret");
    if (s.exit === "cloudflare-named" && !o.token) return say("service.token-gone");
    // A peer may never have this Mac upload one of its own folders to the internet.
    if (o.source && "dir" in o.source && s.from !== ctx.me()) return say("service.folder-here-only", { mac: ctx.nameOf(s.from) });
    return undefined;
  }

  // The server's user first (no sudo, no password), then the code in as that user.
  private async codeIn(run: VmRun, o: ServeOrder): Promise<string | undefined> {
    const t = this.d.tart;
    const src = o.source;
    const u = await t.execRun(run.vm, ["/usr/bin/sudo", "-n", "/usr/sbin/useradd", "--create-home", "--shell", "/bin/bash", SERVER_USER], 30_000);
    if (!u.ok) return say("service.no-user", { why: u.stderr.trim().slice(0, 200) });
    if (src && "dir" in src) {
      const tar = join(run.f!.dir, "code.tar");
      // Dotfiles stay here (.git, .env, .ssh): '.?*' matches each, and not the folder itself, ".".
      const p = await this.d.procs.run({ argv: ["/usr/bin/tar", "-cf", tar, "--exclude", ".?*", "-C", src.dir, "."], env: SYS_ENV, timeoutMs: 10 * 60_000 });
      if (!p.ok) return say("service.cant-pack", { why: p.stderr.trim().slice(0, 200) });
      const size = statSync(tar).size;
      if (size > SOURCE_MAX) return rmSync(tar, { force: true }), say("serve.too-big", { dir: src.dir, size: sizeText(size), max: sizeText(SOURCE_MAX) });
      const r = await t.execRun(run.vm, [...AS_SERVER, "/bin/sh", "-c", 'mkdir -p "$1" && tar -xf - -C "$1"', "sh", WORK], 10 * 60_000, { stdin: { file: tar } });
      rmSync(tar, { force: true });
      return r.ok ? (this.x.note(run, say("service.code-in-from", { dir: src.dir })), undefined) : say("job.code-not-in", { why: r.stderr.trim().slice(0, 200) });
    }
    if (src) {
      // not copy: a script run in the VM
      const script = 'command -v git >/dev/null || { echo "git is not in this image" >&2; exit 127; }; mkdir -p "$1" && cd "$1" && git init -q && git fetch -q --depth 1 "$2" "$3" && git checkout -q FETCH_HEAD';
      const r = await t.execRun(run.vm, [...AS_SERVER, "/bin/sh", "-c", script, "sh", WORK, src.repo, src.ref], 10 * 60_000);
      return r.ok ? (this.x.note(run, say("service.code-in-repo", { repo: src.repo, ref: src.ref })), undefined) : say("service.cant-fetch", { repo: src.repo, ref: src.ref, why: r.stderr.trim().slice(0, 200) });
    }
    const r = await t.execRun(run.vm, [...AS_SERVER, "/bin/mkdir", "-p", WORK], 30_000);
    return r.ok ? undefined : say("service.no-folder");
  }

  // cloudflared into the VM, checked against its pinned hash before it runs.
  private async fetchTunnel(run: VmRun): Promise<string | undefined> {
    const script = 'set -e; mkdir -p "$1"; curl -fsSL --retry 3 -o "$1/cloudflared.part" "$2"; echo "$3  $1/cloudflared.part" | sha256sum -c - >/dev/null; chmod 755 "$1/cloudflared.part"; mv "$1/cloudflared.part" "$1/cloudflared"';
    const r = await this.d.tart.execRun(run.vm, ["/bin/sh", "-c", script, "sh", TOOLS, CLOUDFLARED.url, CLOUDFLARED.sha256], 5 * 60_000);
    return r.ok ? undefined : say("service.no-cloudflared", { version: CLOUDFLARED.version, why: r.stderr.trim().slice(0, 200) });
  }

  // Starts the server or the tunnel in a login shell, as login says. Undefined once it runs; why, if it didn't start.
  private launch(run: VmRun, what: "server" | "tunnel", login: string[], argv: string[], vars: Record<string, string>, onLine?: (l: string) => void): Promise<Child | string> {
    const id = run.service!;
    return new Promise((resolve) => {
      let started = false;
      const last: string[] = [];
      const c = this.d.tart.exec(run.vm, launchArgv(login, argv), {
        stdin: exportsOf(vars),
        onLine: (l) => {
          if (!started && l === STARTED) {
            started = true;
            return resolve(c);
          }
          last.push(l);
          if (last.length > 3) last.shift();
          appendLog(run.f!, `${what}: ${l}`);
          this.d.onLine?.(id, l);
          onLine?.(l);
        },
      });
      if (what === "server") run.cmd = c;
      else run.tunnel = c;
      void c.exited.then((exit) => {
        const name = say(what === "server" ? "service.the-server" : "service.the-tunnel");
        if (!started) return resolve(last.length ? say("service.didnt-start-said", { what: name, exit: exitText(exit), said: last.join(" / ").slice(0, 300) }) : say("service.didnt-start", { what: name, exit: exitText(exit) }));
        if (run.cleaning || run.ended) return;
        this.x.note(run, say("service.stopped", { what: name, exit: exitText(exit) }));
        this.lost(run, what);
      });
    });
  }

  // Checks from outside: every 2 s until the URL answers, then live; then every 30 s, each result reported.
  private watch(run: VmRun, url: string, t0: number): void {
    const id = run.service!;
    let live = false;
    let offline = false;
    let busy = false;
    let stopFast = () => {};
    const check = async () => {
      if (busy || run.cleaning) return;
      busy = true;
      const got = await outsideCheck(this.d.procs, url).catch(() => "fail" as const);
      busy = false;
      if (run.cleaning) return;
      if (live) {
        // This Mac off the internet isn't the service failing: the tunnel reconnects by itself, so the check
        // doesn't count until it can leave this Mac again. Said once in its log.
        if (got === "offline" && !offline) this.x.note(run, say("service.check-offline"));
        offline = got === "offline";
        return run.ctx.report({ type: "service-check", id, ok: got === "pass", ...(offline ? { offline: true } : {}) });
      }
      if (got !== "pass") return;
      live = true;
      stopFast();
      this.x.note(run, say("service.live", { url, secs: ((this.d.procs.now() - t0) / 1000).toFixed(1) }));
      run.ctx.report({ type: "service-live", id, url });
      run.stops.push(this.d.procs.every(CHECK_EVERY_MS, () => void check()));
    };
    stopFast = this.d.procs.every(FIRST_CHECK_EVERY_MS, () => void check());
    run.stops.push(() => stopFast());
    void check();
  }

  // Close: the checks stop, the server and the tunnel end, the VM is stopped and deleted. Idempotent.
  async close(id: string, ctx: ExecutorCtx): Promise<void> {
    const run = [...this.x.runs.values()].find((r) => r.service === id);
    if (!run) {
      // Not started by this agent: whatever VM the engine gave it goes.
      const vm = ctx.service(id)?.vm;
      if (vm && OWN_VM.test(vm)) {
        await this.d.tart.stop(vm);
        await this.x.remove(vm, ctx);
      }
      ctx.report({ type: "service-closed", id });
      return;
    }
    run.ctx = ctx;
    run.cleaning = true;
    for (const s of run.stops.splice(0)) s();
    run.pulling?.();
    run.clone?.kill("KILL");
    run.tunnel?.kill("KILL");
    run.cmd?.kill("KILL");
    await run.starting;
    await this.x.stopVm(run);
    this.x.note(run, say("service.closed"));
    ctx.report({ type: "service-closed", id });
  }
}
