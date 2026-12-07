// The local page that hands GitHub the App's manifest, served while GitHub is being connected. It serves
// 127.0.0.1 only, checks Host exactly, compares tokens in constant time, answers two requests at most, and
// ends at /done, its parent's exit or its time, emitting {"port":N}, then {"code","state"} or {"timeout":true}.
import { spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Clock, realClock } from "../clock.ts";
import { type AppRole, CODE, manifestFor, pageHeaders, ROLES, startPage } from "./github-app.ts";

// open: the start page is opened through a private file, so the page token is never on a command line any local user can read.
// watch: the pid of the process that started it.
export type ListenSetup = { role: AppRole; org: string; appName: string; state: string; pageToken: string; minutes: number; open?: boolean; watch: number };
export type ListenEvent = { port: number } | { code: string; state: string } | { timeout: true } | { parent: true };

export const LISTEN_MINUTES_MAX = 60;
const TOKEN = /^[0-9a-f]{64}$/;

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function setupProblem(v: unknown): string | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return "not a setup";
  const s = v as Record<string, unknown>;
  if (!ROLES.includes(s.role as AppRole)) return "no role";
  if (typeof s.org !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(s.org)) return "no org";
  if (typeof s.appName !== "string" || !/^[a-z0-9][a-z0-9-]{0,33}$/.test(s.appName)) return "no App name";
  if (typeof s.state !== "string" || !TOKEN.test(s.state) || typeof s.pageToken !== "string" || !TOKEN.test(s.pageToken)) return "no tokens";
  if (!Number.isInteger(s.minutes) || (s.minutes as number) < 1 || (s.minutes as number) > LISTEN_MINUTES_MAX) return "no time";
  if (s.open !== undefined && typeof s.open !== "boolean") return "bad open";
  if (!Number.isSafeInteger(s.watch) || (s.watch as number) <= 1) return "no command to watch";
  return undefined;
}

// Deletes the start file, which holds the token: once /start is served, at exit, or after 30 s.
let dropStart: () => void = () => {};

export function openPrivately(url: string, opener: (file: string) => void = (f) => void spawnSync("/usr/bin/open", [f], { env: {}, stdio: "ignore" }), clock: Clock = realClock): void {
  const dir = mkdtempSync(join(tmpdir(), "taskbox-connect-"));
  const file = join(dir, "start.html");
  writeFileSync(file, `<!doctype html><meta http-equiv="refresh" content="0;url=${url.replace(/[^A-Za-z0-9:/._-]/g, "")}"><title>taskbox</title>`, { mode: 0o600 });
  opener(file);
  const gone = () => rmSync(dir, { recursive: true, force: true });
  dropStart = gone;
  clock.after(30_000, gone, { unref: true });
  process.on("exit", gone);
}

export interface ServeOpts {
  opener?: (file: string) => void;
  clock?: Clock;
  parentAlive?: () => boolean;
}

// A request with a wrong host, path, method or token is answered 404 and isn't one of the two, so a favicon or a stranger can't use one up.
export function serveOnce(s: ListenSetup, emit: (e: ListenEvent) => void, o: ServeOpts = {}): { stop(): void; port: number } {
  const why = setupProblem(s);
  if (why) throw new Error(`bad setup: ${why}`);
  const clock = o.clock ?? realClock;
  let answered = 0;
  let started = false;
  let done = false;
  const no = () => new Response("Not found", { status: 404, headers: pageHeaders() });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      // DNS rebinding: only the literal address and this port.
      if (done || answered >= 2 || req.headers.get("host") !== `127.0.0.1:${server.port}` || req.method !== "GET") return no();
      if (u.pathname.startsWith("/start/")) {
        if (started || !same(u.pathname.slice(7), s.pageToken)) return no();
        started = true;
        answered++;
        dropStart();
        const m = manifestFor(s.role, s.org, s.appName, server.port as number);
        return new Response(startPage(s.org, s.state, m, s.role), { headers: pageHeaders() });
      }
      if (u.pathname === "/done") {
        const code = u.searchParams.get("code") ?? "";
        const state = u.searchParams.get("state") ?? "";
        if (!started || !same(state, s.state) || !CODE.test(code)) return no();
        answered++;
        done = true;
        emit({ code, state });
        clock.after(50, () => stop());
        return new Response(`<!doctype html><title>taskbox</title><p>The App is made. Go back to the terminal.</p>`, { headers: pageHeaders() });
      }
      return no();
    },
  });
  const end = (e: ListenEvent) => {
    if (!done) {
      done = true;
      emit(e);
    }
    stop();
  };
  const cancel = clock.after(s.minutes * 60_000, () => end({ timeout: true }));
  const watch = o.parentAlive ? clock.every(1000, () => (o.parentAlive!() ? undefined : end({ parent: true }))) : () => {};
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancel();
    watch();
    server.stop(true);
  };
  emit({ port: server.port as number });
  if (s.open) openPrivately(`http://127.0.0.1:${server.port}/start/${s.pageToken}`, o.opener, clock);
  return { stop, port: server.port as number };
}
