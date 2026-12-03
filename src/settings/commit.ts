// One settings commit's files, validated by this release. The product file must pass alone, or the whole commit is refused;
// an overlay that fails or holds a key outside its class is set aside.
import { safeParse } from "../core/rootfile.ts";
import { BOX_LINUX, unknownKeys, within } from "./classes.ts";
import { checkConfig, type Config } from "./core.ts";
import { DOC_MAX, SETTINGS_V, type Validated } from "./inforce.ts";
import { settings as settingsText } from "../copy/index.ts";

type Doc = Record<string, unknown>;
const isDoc = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);

export function fileDoc(name: string, text: string): Doc | string {
  if (Buffer.byteLength(text) > DOC_MAX) return settingsText.commitDocOver(name, DOC_MAX / 1024);
  let v: unknown;
  try {
    v = safeParse(text);
  } catch (e) {
    return settingsText.commitDocNotJson(name, String((e as Error).message).replace(/[^\x20-\x7e]/g, " ").slice(0, 80));
  }
  return isDoc(v) ? v : settingsText.commitDocNotObject(name);
}

export function overlaid(product: Doc, overlay: Doc): { doc: Doc; kept: Doc; ignored: string[] } {
  const { kept, ignored } = within(overlay, "box");
  const own: Doc = Object.fromEntries(kept);
  const linux = overlay.linux;
  if (linux !== undefined) {
    const at = ignored.indexOf("linux");
    if (at >= 0) ignored.splice(at, 1);
    if (isDoc(linux) && isDoc(product.linux)) {
      const nums: Doc = {};
      for (const [k, v] of Object.entries(linux)) {
        if ((BOX_LINUX as readonly string[]).includes(k)) nums[k] = v;
        else ignored.push(`linux.${k.replace(/[^\x20-\x7e]/g, "").slice(0, 50)}`);
      }
      if (Object.keys(nums).length) own.linux = nums;
    } else ignored.push("linux");
  }
  const doc: Doc = { ...structuredClone(product), ...structuredClone(own) };
  if (isDoc(own.linux)) doc.linux = { ...(product.linux as Doc), ...own.linux };
  return { doc, kept: own, ignored };
}

const check = (d: Doc) => checkConfig(structuredClone(d) as unknown as Config, () => {});
const why = (e: unknown) => String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 240);

export type Checked = { ok: true; v: Validated } | { ok: false; why: string };

export function validateCommit(o: { sha: string; repo: string; box: string; product: string | undefined; overlay: string | undefined; now: number }): Checked {
  if (o.product === undefined) return { ok: false, why: settingsText.commitNoTaskboxJson };
  const product = fileDoc("taskbox.json", o.product);
  if (typeof product === "string") return { ok: false, why: product };
  try {
    check(product);
  } catch (e) {
    return { ok: false, why: why(e) };
  }
  const base = { v: SETTINGS_V, sha: o.sha, repo: o.repo, box: o.box, product, unknown: unknownKeys(product), readAt: o.now } as const;
  if (o.overlay === undefined) return { ok: true, v: { ...base, overlay: null, doc: product, overlayIgnored: [] } };
  const name = `boxes/${o.box}.json`;
  const overlay = fileDoc(name, o.overlay);
  if (typeof overlay === "string") return { ok: true, v: { ...base, overlay: null, doc: product, overlayIgnored: [], overlayProblem: overlay } };
  const { doc, kept, ignored } = overlaid(product, overlay);
  try {
    check(doc);
  } catch (e) {
    return { ok: true, v: { ...base, overlay: null, doc: product, overlayIgnored: ignored, overlayProblem: settingsText.commitWith(name, why(e).replace(/^taskbox\.json: /, "")).slice(0, 240) } };
  }
  return { ok: true, v: { ...base, overlay: kept, doc, overlayIgnored: ignored } };
}

export function docProblem(d: Doc): string | undefined {
  try {
    check(d);
    return undefined;
  } catch (e) {
    return why(e);
  }
}

export function findSettingsRepo(repos: readonly string[], releaseRepo?: string): { repo: string } | { none: true } | { several: string[] } {
  const rest = repos.filter((r) => r !== releaseRepo);
  if (rest.length === 1) return { repo: rest[0]! };
  return rest.length ? { several: rest.slice(0, 5) } : { none: true };
}
