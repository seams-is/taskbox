// taskbox diagnose --box NAME on the controller: the box's signed answer carries the bundle (cmd/diagnose.ts), and the
// controller keeps it under its own folder, at 0700, and says where. The bundle itself never goes to the screen.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleFiles } from "../diagnose.ts";
import { asciiJson, forward, type ForwardIo } from "./forward.ts";
import type { Deps } from "./reach.ts";
import { controller } from "../copy/index.ts";

export async function diagnoseFromController(d: Deps, argv: readonly string[], io: ForwardIo, send: typeof forward = forward): Promise<number> {
  const json = argv.includes("--json");
  const got: string[] = [];
  const code = await send(d, [...argv.filter((w) => w !== "--json"), "--json"], { ...io, out: (l) => void got.push(l) });
  let saved = 0;
  for (const line of got) {
    let e: { box?: { name?: unknown } | null; at?: unknown; result?: { bundle?: unknown } | null; lines?: unknown } | undefined;
    try {
      e = JSON.parse(line);
    } catch {}
    const bundle = e?.result?.bundle;
    if (!e || !bundle || typeof bundle !== "object") {
      if (json) io.out(line);
      else if (Array.isArray(e?.lines)) for (const l of e!.lines as unknown[]) if (typeof l === "string") io.out(l);
      continue;
    }
    const box = String(e.box?.name ?? "box").replace(/[^a-z0-9-]/g, "").slice(0, 63) || "box";
    const stamp = String(e.at ?? new Date(d.now()).toISOString()).replace(/[^0-9TZ]/g, "-");
    const dir = join(d.home.dir, "diagnose", `${box}-${stamp}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, text] of Object.entries(bundleFiles(bundle as Record<string, unknown>))) writeFileSync(join(dir, name), text, { mode: 0o600 });
    saved++;
    if (json) {
      const { bundle: _b, ...rest } = e.result as Record<string, unknown>;
      io.out(asciiJson({ ...e, result: { ...rest, path: dir } }));
    } else io.out(controller.diagnoseSaved(box, dir));
  }
  return saved || code !== 0 ? code : 1;
}
