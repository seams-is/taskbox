// The CLI against a real agent in process: main() with the real localHandler, code packed by the real
// source.ts (Apple's git and tar), its bytes streamed to the handler as the socket would, and outputs unpacked
// for real. A job executor that runs nothing but behaves as a job does: a log, an out/ folder, an exit.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "../src/shell/agent.ts";
import type { ExecutorCtx, WorkEffect } from "../src/shell/effects.ts";
import { type Io, main } from "../src/shell/main.ts";
import { realRun } from "../src/shell/run.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { pack, unpackInto } from "../src/shell/source.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { FakeExecutor, offersYes } from "./shell-kit.ts";
import type { Offers, WorkKind } from "../src/engine/index.ts";
import { tmp } from "./tmpclean.ts";

export function cliFor(a: Agent, o: { cwd?: string; folders?: string[]; env?: Record<string, string>; answer?: () => string; app?: boolean } = {}) {
  const dir = tmp("cli-");
  const handle = localHandler(a, {} as never, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
  const out: string[] = [];
  let sleeps = 0;
  const run = (req: Record<string, unknown>, onLine: (v: Record<string, unknown>) => boolean | void, bytes?: Uint8Array) =>
    new Promise<void>((resolve) => {
      let done = false;
      const end = () => ((done = true), resolve());
      void handle(structuredClone(req), (v) => {
        if (!done && onLine(v as Record<string, unknown>) === false) end();
      }, end, (sink) => {
        // As the socket does: the bytes after the line, in pieces.
        if (bytes) for (let i = 0; i < bytes.length; i += 5) sink(bytes.subarray(i, i + 5));
      });
    });
  const call = async (req: Record<string, unknown>) => {
    let got: Record<string, unknown> = {};
    const p = run(req, (v) => ((got = v), false));
    // Workshop.app, as it answers an ask: the person's yes, with this Mac's person key (app: false, nobody there).
    const k = req.op === "ask-person" && o.app !== false ? a.asking : undefined;
    if (k) {
      const e = k.event as { offers: Offers; caps?: Record<WorkKind, number> };
      await run({ op: "answer-ask", id: k.id, proof: offersYes(a, e.offers, e.caps) }, () => false);
    }
    await p;
    return got;
  };
  const io: Io = {
    call,
    stream: (req, onLine) => run(req, onLine),
    out: (l) => void out.push(l),
    tty: true,
    prompt: async () => o.answer?.() ?? "",
    sleep: async () => {
      if (++sleeps > 10_000) throw new Error("the CLI waited forever");
      await new Promise((r) => setTimeout(r, 0));
    },
    folder: (p) => (o.folders?.includes(p) ? p : undefined),
    env: (n) => o.env?.[n],
    pack: (d) => pack(realRun, o.cwd ?? process.cwd(), d),
    upload: async (req, file) => {
      let got: Record<string, unknown> = {};
      await run(req, (v) => ((got = v), false), new Uint8Array(readFileSync(file)));
      return got;
    },
    unpack: (archive, into, force) => unpackInto(realRun, archive, into, force),
    version: "4.0.0",
  };
  return { io, out, go: (...argv: string[]) => main(argv, io, () => a.now) };
}

// A job that "runs": it checks its code came, writes a log and out/result.txt, and exits with what the
// command's first word says (exit-N), else 0. Its cleanup packs out/ with Apple's tar, as the executors do.
export class JobExecutor extends FakeExecutor {
  constructor() {
    super(true);
  }
  override async handle(e: WorkEffect, ctx: ExecutorCtx) {
    this.ctx = ctx;
    this.seen.push(e);
    if (e.do === "start-item") {
      const it = ctx.item(e.id)!;
      const p = ctx.payload(e.id) as { command: string[]; source?: unknown } | undefined;
      const f = folderIn(ctx.dir(e.id));
      mkdirSync(join(f.src, "out"), { recursive: true });
      writeFileSync(f.log, `code: ${existsSync(join(ctx.dir(e.id), "source.tar")) ? "sent" : "none"}\nrunning ${(p?.command ?? []).join(" ")}\n`);
      writeFileSync(join(f.src, "out", "result.txt"), `${it.id} ran\n`);
      if (it.shape === "workspace") return void (this.running.add(e.id), ctx.report({ type: "item-up", id: e.id }));
      if (p?.command[0] === "fail-start") return void ctx.report({ type: "item-start-failed", id: e.id, reason: "prestart" });
      ctx.report({ type: "item-up", id: e.id });
      // hold: it runs until the test ends it (item-finished).
      if (p?.command[0] === "hold") return void this.running.add(e.id);
      const exit = /^exit-(\d+)$/.exec(p?.command[0] ?? "")?.[1] ?? "0";
      ctx.report({ type: "item-finished", id: e.id, result: `exit ${exit}` });
      return;
    }
    if (e.do === "clean-up") {
      const f = folderIn(ctx.dir(e.id));
      if (existsSync(join(f.src, "out"))) await realRun(["/usr/bin/tar", "-cf", f.outputs, "-C", f.src, "--", "out"], { limitMs: 30_000, maxBytes: 64_000 });
      this.running.delete(e.id);
      ctx.report({ type: "cleaned-up", id: e.id });
      return;
    }
    return super.handle(e, ctx);
  }
}

// A git repo with one commit, in a temp folder.
export async function repo(): Promise<string> {
  const d = tmp("repo-");
  writeFileSync(join(d, "Makefile"), "test:\n\ttrue\n");
  for (const argv of [["init", "-q"], ["add", "Makefile"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one"]])
    await realRun(["/usr/bin/git", "-C", d, ...argv], { limitMs: 30_000, maxBytes: 64_000 });
  return d;
}
