// The CLI's tests, run against the Go CLI (go/internal/cli) as well as the TypeScript one. A preload, on only when
// TASKBOX_GO_CLI names a Go taskbox built with the testhooks tag:
//   TASKBOX_GO_CLI=/path/to/taskbox bun test --preload ./test/go-cli.ts test/shell-cli.test.ts ...
// It puts goMain in main()'s place. goMain runs the Go binary on the same words, and serves its Io over two pipes
// from the Io the test built: every request to the background process, every line printed, every prompt, sleep,
// clock read and file the CLI touches goes to the test's own fakes, as when main() runs in this process. So the
// same tests, with the same expectations, pass for both, and nothing in a test knows which CLI it drove.
// TASKBOX_GO_CLI_LOG names a file that gets each command line run, and how it exited, for the CI summary.
import { afterAll, mock } from "bun:test";
import { appendFileSync, closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import * as real from "../src/shell/main.ts";
import type { Io } from "../src/shell/main.ts";
import type { Packed } from "../src/shell/source.ts";

const bin = process.env.TASKBOX_GO_CLI;
const log = process.env.TASKBOX_GO_CLI_LOG;
const live = new Set<{ kill(): void }>();

if (bin) {
  mock.module(join(import.meta.dir, "..", "src", "shell", "main.ts"), () => ({ ...real, main: goMain }));
  afterAll(() => {
    for (const c of live) c.kill();
  });
}

type Msg = { fn: string; more?: boolean; req?: Record<string, unknown>; line?: string; q?: string; ms?: number; path?: string; name?: string; dir?: string; handle?: string; file?: string; archive?: string; force?: boolean };

export async function goMain(argv: string[], io: Io, now: () => number): Promise<number> {
  // Two pipes: the Go CLI's requests, and the answers. Read and written here with this thread held, so the test's
  // world stands still while the Go CLI works, as it does while main() runs code between two awaits: it runs on
  // only while the Go CLI waits on what main() awaits (the background process, a prompt, a sleep, the code).
  const dir = mkdtempSync("/tmp/tbgo-");
  for (const f of ["req", "ans"]) if (Bun.spawnSync(["/usr/bin/mkfifo", join(dir, f)]).exitCode !== 0) throw new Error("go-cli: mkfifo failed");
  const packs = new Map<string, Packed>();
  const has = [io.err && "err", io.folder && "folder", io.env && "env", io.screen && "screen", io.start && "start", io.pack && "pack", io.upload && "upload", io.unpack && "unpack"].filter(Boolean).join(",");
  const c = Bun.spawn([bin!, ...argv], {
    env: {
      ...process.env,
      TZ: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      TASKBOX_TEST_IO: dir,
      TASKBOX_TEST_HAS: has,
      TASKBOX_TEST_TTY: io.tty ? "1" : "0",
      TASKBOX_TEST_VERSION: io.version ?? "",
      TASKBOX_TEST_PID: String(process.pid),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  live.add(c);
  const stdout = new Response(c.stdout).text();
  const stderr = new Response(c.stderr).text();
  // The Go CLI opens req to write, then ans to read: the same order here, so neither waits on the other forever.
  const reqFd = openSync(join(dir, "req"), "r");
  const ansFd = openSync(join(dir, "ans"), "w");
  const chunk = Buffer.alloc(1 << 16);
  let buf = Buffer.alloc(0);
  const next = (): Msg | undefined => {
    for (;;) {
      const nl = buf.indexOf(10);
      if (nl >= 0) {
        const l = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 1);
        return JSON.parse(l) as Msg;
      }
      const n = readSync(reqFd, chunk, 0, chunk.length, null);
      if (n === 0) return undefined; // the Go CLI exited
      buf = Buffer.concat([buf, chunk.subarray(0, n)]);
    }
  };
  let gone = false;
  const send = (v: unknown) => {
    if (gone) return;
    const b = Buffer.from(`${JSON.stringify(v)}\n`);
    try {
      for (let at = 0; at < b.length; ) at += writeSync(ansFd, b, at);
    } catch {
      gone = true; // EPIPE: it exited
    }
  };
  // What main() does without an await is answered here without one, so nothing else runs meanwhile.
  const atOnce = (m: Msg): unknown => {
    switch (m.fn) {
      case "out":
        return void io.out(m.line!);
      case "err":
        return void (io.err ?? io.out)(m.line!);
      case "now":
        return { n: now() };
      case "folder": {
        const p = io.folder!(m.path!);
        return { ok: p !== undefined, s: p ?? "" };
      }
      case "env": {
        const v = io.env!(m.name!);
        return { ok: v !== undefined, s: v ?? "" };
      }
      case "screen":
        return { b: io.screen!() };
      case "drop":
        return void packs.get(m.handle!)?.drop();
    }
    return NOT_NOW;
  };
  const serve = async (m: Msg): Promise<void> => {
    const got = atOnce(m);
    if (got !== NOT_NOW) return send(got ?? {});
    switch (m.fn) {
      case "call":
        return send(await io.call(m.req!));
      case "stream": {
        let over = false;
        await io.stream(m.req!, (v) => {
          if (over) return false;
          send({ line: v });
          // The Go CLI's handling of the line, as main()'s onLine: no await in it.
          for (;;) {
            const r = next();
            if (!r) {
              over = true;
              return false;
            }
            if (r.fn === "next") {
              if (!r.more) over = true;
              return r.more ? undefined : false;
            }
            const g = atOnce(r);
            if (g === NOT_NOW) throw new Error(`go-cli: the Go CLI asked for ${r.fn} while it handled a line of a stream, where main() can't wait`);
            send(g ?? {});
          }
        });
        if (!over) send({ end: true });
        return;
      }
      case "upload":
        return send(await io.upload!(m.req!, m.file!));
      case "prompt":
        return send({ s: await io.prompt(m.q!) });
      case "sleep":
        await io.sleep(m.ms!);
        return send({});
      case "start": {
        const r = await io.start!();
        return send({ why: r.ok ? "" : r.why });
      }
      case "pack": {
        const p = await io.pack!(m.dir);
        if (!p) return send({});
        if ("why" in p) return send({ why: p.why });
        const handle = String(packs.size);
        packs.set(handle, p);
        return send({ file: p.file, size: p.size, sha256: p.sha256, ...(p.commit ? { commit: p.commit } : {}), what: p.what, handle });
      }
      case "unpack":
        return send({ why: (await io.unpack!(m.archive!, m.dir!, m.force)) ?? "" });
    }
    throw new Error(`go-cli: the Go CLI asked for ${m.fn}, which this harness doesn't serve`);
  };
  try {
    for (let m = next(); m; m = next()) {
      const got = atOnce(m);
      if (got !== NOT_NOW) send(got ?? {});
      else await serve(m);
    }
  } catch (e) {
    c.kill();
    throw e;
  } finally {
    closeSync(reqFd);
    closeSync(ansFd);
    rmSync(dir, { recursive: true, force: true });
  }
  const code = await c.exited;
  live.delete(c);
  const said = (await stdout) + (await stderr);
  if (log) appendFileSync(log, `${JSON.stringify({ argv, code })}\n`);
  // Everything the Go CLI says goes through the Io: anything on its own stdout or stderr is a crash.
  if (said || c.signalCode) throw new Error(`the Go CLI crashed (exit ${code}${c.signalCode ? `, ${c.signalCode}` : ""}) on taskbox ${argv.join(" ")}:\n${said}`);
  return code;
}

const NOT_NOW = Symbol("not now");
