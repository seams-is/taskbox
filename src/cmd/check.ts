import type { BoxCtx, CommandSpec } from "../command.ts";
import { cli, status, tui } from "../copy/index.ts";
import { captured, oneJsonLine, UNREADABLE } from "../cmdkit.ts";

async function context(c: BoxCtx) {
  const { loadConfig, withSourceKey } = await import("../config.ts");
  const cfg = loadConfig(c.p.app, c.p.boxSettings);
  return { sys: c.ops.sys, cfg, paths: withSourceKey(c.p, cfg), uid: c.uid, serviceUid: c.cu };
}

type Ctx = Awaited<ReturnType<typeof context>>;

// The guard's last full check (checkcache.ts), read as this caller may read it: names and results only for a reader
// who may not read each detail (ops.ts checkReader).
async function cached(c: BoxCtx, ctx: Ctx) {
  const { readCachedChecks } = await import("../checkcache.ts");
  const { checkReader } = await import("../ops.ts");
  const r = readCachedChecks(c.p, c.deps.rootUid ?? 0);
  if (r.kind !== "ok") return undefined;
  const all = (await checkReader(ctx, c.ops)) !== "names";
  return { at: r.value.at, checks: r.value.checks.map((k) => (all ? k : { name: k.name, status: k.status })) };
}

async function cachedText(c: BoxCtx, ctx: Ctx): Promise<number> {
  const k = await cached(c, ctx);
  if (!k) return c.say(status.cachedChecksNone), 1;
  const { boxNameOf } = await import("../tui/sources.ts");
  const { colourOn, printer, title } = await import("../ui/print.ts");
  const { checkText } = await import("../ui/checks.ts");
  const { agoText } = await import("../tui/view.ts");
  printer(c.say, colourOn(c.deps.redraws?.(), c.env))(title(await boxNameOf(c.ops.sys, c.root), status.checksFrom(agoText(c.ops.sys.now() - k.at))), ...checkText(k));
  return k.checks.some((r) => r.status === "FAIL") ? 1 : 0;
}

export const commands: CommandSpec[] = [
  {
    path: ["check"],
    summary: cli.summaryCheck,
    who: ["anyone"],
    flags: ["json"],
    options: [{ name: "--away" }, { name: "--cached" }],
    shell: true,
    sharedReads: true,
    verdict: true,
    did: cli.didCheck,
    async run(c) {
      const { loadVersions } = await import("../config.ts");
      const { check } = await import("../ops.ts");
      const { away } = await import("../away.ts");
      const ctx = await context(c);
      if (c.opts.away) return away(ctx, c.ops);
      if (c.opts.cached) return cachedText(c, ctx);
      const { boxNameOf } = await import("../tui/sources.ts");
      const { colourOn } = await import("../ui/print.ts");
      return check(ctx, c.ops, loadVersions(c.p.app), false, { name: await boxNameOf(c.ops.sys, c.root), colour: colourOn(c.deps.redraws?.(), c.env) });
    },
    answer: async (c) => {
      const { loadVersions } = await import("../config.ts");
      const { check } = await import("../ops.ts");
      const { away } = await import("../away.ts");
      let ctx: Awaited<ReturnType<typeof context>>;
      let versions: ReturnType<typeof loadVersions> | undefined;
      try {
        ctx = await context(c);
        versions = c.opts.away ? undefined : loadVersions(c.p.app);
      } catch {
        return { v3: { answers: 3, kind: "error", error: "unreadable" }, exit: 1 };
      }
      if (c.opts.cached) {
        const k = await cached(c, ctx);
        const checks = k?.checks ?? [];
        return { v3: { answers: 3, kind: "check", checks }, exit: checks.some((r) => r.status === "FAIL") ? 1 : 0, result: { cached: true, at: k?.at ?? null, checks } };
      }
      const r = await captured(c, (ops) => (versions === undefined ? away(ctx, ops, true) : check(ctx, ops, versions, true)));
      const v3 = oneJsonLine(r.lines);
      if (!v3) return { v3: UNREADABLE, exit: 1 };
      const { answers: _a, kind: _k, ...fields } = v3;
      return { v3, exit: r.exit, result: c.opts.away ? { away: true, ...fields } : fields };
    },
    // --json's lines stay plain ASCII rows; the controller prints the result in ui/checks.ts's look.
    linesFrom: (result) => {
      if (result.cached === true && result.at === null) return [status.cachedChecksNone];
      const rows = Array.isArray(result.checks) ? (result.checks as { name?: unknown; status?: unknown; detail?: unknown; fix?: unknown; asker?: unknown }[]) : [];
      const lines = rows.flatMap((k) => [
        status.checkRow(String(k.status ?? "").padEnd(4), String(k.name ?? ""), typeof k.detail === "string" && k.detail ? status.checkDetail(k.detail) : ""),
        ...(k.status === "FAIL" && typeof k.fix === "string" && k.fix ? [status.checkFix(k.fix)] : []),
      ]);
      // Counted as the live screen counts (tui/view.ts): a row marked "asker" apart, so every view gives the same count.
      const failed = rows.filter((k) => k.status === "FAIL" && k.asker !== true).length;
      const asker = rows.filter((k) => k.status === "FAIL" && k.asker === true).length;
      lines.push("", failed || asker ? status.checksFailed(failed, rows.length) : status.checksPass(rows.length));
      if (asker) lines.push(tui.checksAsker(asker));
      return lines;
    },
  },
];
