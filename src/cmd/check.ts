import type { BoxCtx, CommandSpec } from "../command.ts";
import { cli, status, tui } from "../copy/index.ts";
import { captured, oneJsonLine, UNREADABLE } from "../cmdkit.ts";

async function context(c: BoxCtx) {
  const { loadConfig, withSourceKey } = await import("../config.ts");
  const cfg = loadConfig(c.p.app, c.p.boxSettings);
  return { sys: c.ops.sys, cfg, paths: withSourceKey(c.p, cfg), uid: c.uid, serviceUid: c.cu };
}

export const commands: CommandSpec[] = [
  {
    path: ["check"],
    summary: cli.summaryCheck,
    who: ["anyone"],
    flags: ["json"],
    options: [{ name: "--away" }],
    shell: true,
    sharedReads: true,
    verdict: true,
    did: cli.didCheck,
    async run(c) {
      const { loadVersions } = await import("../config.ts");
      const { check } = await import("../ops.ts");
      const { away } = await import("../away.ts");
      const ctx = await context(c);
      return c.opts.away ? away(ctx, c.ops) : check(ctx, c.ops, loadVersions(c.p.app), false);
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
      const r = await captured(c, (ops) => (versions === undefined ? away(ctx, ops, true) : check(ctx, ops, versions, true)));
      const v3 = oneJsonLine(r.lines);
      if (!v3) return { v3: UNREADABLE, exit: 1 };
      const { answers: _a, kind: _k, ...fields } = v3;
      return { v3, exit: r.exit, result: c.opts.away ? { away: true, ...fields } : fields };
    },
    linesFrom: (result) => {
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
