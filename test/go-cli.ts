// The CLI's tests, run against the Go CLI (go/internal/cli) as well as the TypeScript one. A preload, on only when
// TASKBOX_GO_CLI names a Go taskbox built with the testhooks tag:
//   TASKBOX_GO_CLI=/path/to/taskbox bun test --preload ./test/go-cli.ts test/shell-cli.test.ts ...
// It puts goMain in main()'s place. goMain runs the Go binary on the same words, and serves its Io over a socket
// from the Io the test built: every request to the background process, every line printed, every prompt, sleep,
// clock read and file the CLI touches goes to the test's own fakes, as when main() runs in this process. So the
// same tests, with the same expectations, pass for both, and nothing in a test knows which CLI it drove.
// TASKBOX_GO_CLI_LOG names a file that gets each command line run, and how it exited, for the CI summary.
import { afterAll, mock } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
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

type Msg = { fn: string; req?: Record<string, unknown>; line?: string; q?: string; ms?: number; path?: string; name?: string; dir?: string; handle?: string; file?: string; archive?: string; force?: boolean };

export async function goMain(argv: string[], io: Io, now: () => number): Promise<number> {
  // A short path: a socket's is at most 103 bytes, and the tests' temp folder is deep in the repo.
  const dir = mkdtempSync("/tmp/tbgo-");
  const path = join(dir, "io.sock");
  const packs = new Map<string, Packed>();
  let failure: unknown;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const fail = (e: unknown) => {
    failure ??= e;
    child?.kill();
  };
  const serve = async (m: Msg, conn: Socket, closed: () => boolean): Promise<void> => {
    const answer = (v: unknown) => void (closed() || conn.end(`${JSON.stringify(v)}\n`));
    switch (m.fn) {
      case "call":
        return answer(await io.call(m.req!));
      case "stream":
        await io.stream(m.req!, (v) => {
          if (closed()) return false;
          conn.write(`${JSON.stringify(v)}\n`);
        });
        return void (closed() || conn.end());
      case "upload":
        return answer(await io.upload!(m.req!, m.file!));
      case "out":
        io.out(m.line!);
        return answer({});
      case "err":
        (io.err ?? io.out)(m.line!);
        return answer({});
      case "prompt":
        return answer({ s: await io.prompt(m.q!) });
      case "sleep":
        await io.sleep(m.ms!);
        return answer({});
      case "now":
        return answer({ n: now() });
      case "folder": {
        const p = io.folder!(m.path!);
        return answer({ ok: p !== undefined, s: p ?? "" });
      }
      case "env": {
        const v = io.env!(m.name!);
        return answer({ ok: v !== undefined, s: v ?? "" });
      }
      case "screen":
        return answer({ b: io.screen!() });
      case "start": {
        const r = await io.start!();
        return answer({ why: r.ok ? "" : r.why });
      }
      case "pack": {
        const p = await io.pack!(m.dir);
        if (!p) return answer({});
        if ("why" in p) return answer({ why: p.why });
        const handle = String(packs.size);
        packs.set(handle, p);
        return answer({ file: p.file, size: p.size, sha256: p.sha256, ...(p.commit ? { commit: p.commit } : {}), what: p.what, handle });
      }
      case "drop":
        packs.get(m.handle!)?.drop();
        return answer({});
      case "unpack":
        return answer({ why: (await io.unpack!(m.archive!, m.dir!, m.force)) ?? "" });
    }
    throw new Error(`go-cli: the Go CLI asked for ${m.fn}, which this harness doesn't serve`);
  };
  const server = createServer((conn) => {
    let buf = "";
    let started = false;
    let closed = false;
    conn.on("close", () => void (closed = true));
    conn.on("error", () => void (closed = true));
    conn.on("data", (d) => {
      if (started) return;
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      started = true;
      serve(JSON.parse(buf.slice(0, nl)) as Msg, conn, () => closed).catch((e) => {
        fail(e);
        conn.destroy();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const has = [io.err && "err", io.folder && "folder", io.env && "env", io.screen && "screen", io.start && "start", io.pack && "pack", io.upload && "upload", io.unpack && "unpack"].filter(Boolean).join(",");
  try {
    const c = Bun.spawn([bin!, ...argv], {
      env: {
        ...process.env,
        TZ: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        TASKBOX_TEST_IO: path,
        TASKBOX_TEST_HAS: has,
        TASKBOX_TEST_TTY: io.tty ? "1" : "0",
        TASKBOX_TEST_VERSION: io.version ?? "",
        TASKBOX_TEST_PID: String(process.pid),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    child = c;
    live.add(c);
    const [code, stdout, stderr] = await Promise.all([c.exited, new Response(c.stdout).text(), new Response(c.stderr).text()]);
    live.delete(c);
    if (log) appendFileSync(log, `${JSON.stringify({ argv, code })}\n`);
    if (failure) throw failure;
    // Everything the Go CLI says goes through the Io: anything on its own stdout or stderr is a crash.
    if (stdout || stderr || code === 3 || code === null) throw new Error(`the Go CLI crashed (exit ${code}) on taskbox ${argv.join(" ")}:\n${stdout}${stderr}`);
    return code;
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
