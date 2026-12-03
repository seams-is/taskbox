// The controller's signed taskbox diagnose: root builds the bundle (diagnose.ts) and leaves it in root's folder, at 0400 for the
// agent account alone, which reads it in the same command (cmd/diagnose.ts). The keeping pass removes one left past an hour.
import { chmodSync, lchownSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HandlerCtx, SignedHandler } from "../core/dispatch.ts";
import { writeOwnedText } from "../core/rootfile.ts";
import { agentUid } from "../workspace/pass.ts";
import { guard as words } from "../copy/index.ts";

const hoursOf = (args: Record<string, unknown>) => (args.hours === undefined ? undefined : Number(args.hours));

export const handlers = {
  signed: [
    {
      action: "diagnose",
      subject: () => "box",
      check: (args) => {
        const extra = Object.keys(args).filter((k) => k !== "hours");
        if (extra.length) return words.diagnoseArgs;
        const h = hoursOf(args);
        return h === undefined || (Number.isSafeInteger(h) && h >= 1 && h <= 168) ? undefined : words.diagnoseArgs;
      },
      async apply(c: HandlerCtx, r) {
        const { bundleDir, diagnoseBundle, DIAGNOSE_HOURS } = await import("../diagnose.ts");
        const agent = await agentUid({ sys: c.sys, cfg: c.cfg, p: c.p, rootUid: c.rootUid });
        if (agent === undefined) return { ok: false, said: words.diagnoseNoAgent, code: "failed" };
        const b = await diagnoseBundle({ sys: c.sys, cfg: c.cfg, p: c.p, rootUid: c.rootUid }, hoursOf(r.statement.args) ?? DIAGNOSE_HOURS);
        const dir = bundleDir(c.p);
        mkdirSync(dir, { recursive: true, mode: 0o711 });
        const st = lstatSync(dir);
        if (!st.isDirectory() || st.uid !== c.rootUid) return { ok: false, said: words.diagnoseFolderNotRoots(dir), code: "failed" };
        chmodSync(dir, 0o711);
        const file = join(dir, `${r.id}.json`);
        writeOwnedText(file, JSON.stringify(b), { mode: 0o400, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) });
        (c.chown ?? lchownSync)(file, agent, 20);
        return { ok: true, said: words.diagnoseReady };
      },
    } satisfies SignedHandler,
  ],
};
