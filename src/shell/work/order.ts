// A work order: what an item runs. The engine's item says how big it is and where it may run; the order says
// what to do there. It arrives as the item's payload (src/shell/effects.ts), plain JSON, and is checked here.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { Payload } from "../effects.ts";
import { say } from "../../copy/copy.ts";
import { EMBEDDED } from "../embedded.ts";
import { SOURCE_MAX } from "../limits.ts";

// The code's archive: the submitting Mac streams its bytes to the box beside a signed message naming their size
// and sha256 (upload.ts), and the box keeps them in the item's own folder under this name. A job never names a
// path on the box.
export const SOURCE_FILE = "source.tar";
export { SOURCE_MAX } from "../limits.ts";
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// A file's size and sha256, read as a stream: an archive can be larger than memory should hold.
export async function hashFile(file: string): Promise<{ size: number; sha256: string }> {
  const h = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    h.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { size, sha256: h.digest("hex") };
}

// taskbox's own images, pinned by digest in versions.json: a VM runs exactly the image this release was tested
// with, never whatever a tag points at today. tag says where the digest was read; a newer one comes in by a
// versions.json change in a PR (docs/release.md). A person's own --image runs as they gave it.
export type ImagePin = { tag: string; image: string };
export const IMAGES = (JSON.parse(EMBEDDED["versions.json"]) as { images: Record<"linux" | "macos" | "macosXcode", ImagePin> }).images;
// What a VM job runs in when it names no image: one place, so the CLI and the executors agree.
export const DEFAULT_IMAGES = { linux: IMAGES.linux.image, macos: IMAGES.macos.image } as const;
// The folder in the work folder whose contents come back as the job's outputs (taskbox run --out).
export const OUT_DIR = "out";

// A VM's image is a registry reference, host/path:tag or host/path@sha256:digest, never a VM already on this Mac.
const IMAGE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?(\/[a-z0-9]+([._-][a-z0-9]+)*)+(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})$/;
export const imageProblem = (image: unknown): string | undefined =>
  typeof image === "string" && image.length <= 300 && IMAGE.test(image) ? undefined : "the image must be a registry reference, such as ghcr.io/cirruslabs/ubuntu:latest or one pinned @sha256:";

// Why a folder can't be served (taskbox serve DIR), or undefined: never the disk, the home folder or a folder
// above it, whose files would all be on the internet. Dotfiles are left out of what is sent (serve.ts codeIn).
export function serveFolderProblem(dir: string, home: string): string | undefined {
  const d = normalize(dir).replace(/(.)\/+$/, "$1");
  return d === "/" || d === home || home.startsWith(`${d}/`) ? say("serve.too-wide", { dir: d }) : undefined;
}

// The item's archive, as sent: its bytes, checked against the size and hash in the order; or why not.
export async function sourceIn(dir: string, s: NonNullable<WorkOrder["source"]>): Promise<string | { file: string }> {
  const file = join(dir, SOURCE_FILE);
  let got: { size: number; sha256: string };
  try {
    got = await hashFile(file);
  } catch {
    return "the code's archive wasn't sent with the job";
  }
  return got.size === s.size && got.sha256 === s.sha256 ? { file } : "the code's archive doesn't match its size and hash";
}

// What the log line says the code was: a commit, or a folder sent as it was.
export const sourceText = (s: NonNullable<WorkOrder["source"]>) => (s.commit ? `code at ${s.commit}` : `code sent as a folder (${s.sha256.slice(0, 12)})`);

export interface WorkOrder {
  // The code, as an archive of a repo at one commit or of a folder (no commit), sent with the item: see SOURCE_FILE.
  source?: { commit?: string; size: number; sha256: string };
  // Run in the work folder, as the box's user. Empty for a workspace that only holds the Mac or a VM.
  command: string[];
  env?: Record<string, string>;
  // Never passed to work marked "no secrets", or to any work on a box set to take none.
  secrets?: Record<string, string>;
  // Paths inside the work folder to bring back, as one archive, once the item ends.
  outputs?: string[];
  // A VM's image, as Tart names it. Pinned by digest where it can be.
  image?: string;
  cpus?: number;
  // The job's ceiling: past it the item stops renewing its lease, and the engine ends it as timed out.
  maxMinutes?: number;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// Why an order can't run, or undefined. Checked before anything starts, so a bad order fails as prestart.
export function orderProblem(o: WorkOrder, vm: boolean): string | undefined {
  if (!Array.isArray(o.command) || o.command.some((a) => typeof a !== "string" || a.includes("\0"))) return "the command isn't a list of words";
  for (const k of [...Object.keys(o.env ?? {}), ...Object.keys(o.secrets ?? {})]) if (!NAME.test(k)) return `${k} isn't a variable name`;
  for (const v of [...Object.values(o.env ?? {}), ...Object.values(o.secrets ?? {})]) if (typeof v !== "string" || v.includes("\0")) return "a variable's value isn't plain text";
  for (const p of o.outputs ?? []) if (!p || isAbsolute(p) || normalize(p).startsWith("..") || p.startsWith("-")) return `output ${p} must be a path inside the work folder`;
  if (o.source && ((o.source.commit !== undefined && !/^[0-9a-f]{7,64}$/.test(o.source.commit)) || !Number.isInteger(o.source.size) || o.source.size < 1 || o.source.size > SOURCE_MAX || !/^[0-9a-f]{64}$/.test(o.source.sha256)))
    return "the source is its archive's size and sha256, and the commit when it is a repo's";
  if (vm && !o.image) return "a VM needs an image";
  if (vm) {
    const bad = imageProblem(o.image);
    if (bad) return bad;
  }
  if (o.cpus !== undefined && !(Number.isInteger(o.cpus) && o.cpus >= 1 && o.cpus <= 64)) return "cpus must be 1 to 64";
  if (o.maxMinutes !== undefined && !(o.maxMinutes > 0)) return "the ceiling must be some minutes";
  return undefined;
}

const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
const record = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

// The payload as an order, or why it isn't one. Unknown fields are refused, so a typo never runs as a default.
export function orderOf(p: Payload | undefined, vm: boolean): WorkOrder | string {
  if (!p) return "there's no work order for it";
  const known = ["source", "command", "env", "secrets", "outputs", "image", "cpus", "maxMinutes"];
  const extra = Object.keys(p).find((k) => !known.includes(k));
  if (extra) return `the work order has an unknown field, ${extra}`;
  const s = p.source as Record<string, unknown> | undefined;
  if (s !== undefined && (s === null || typeof s !== "object" || !["commit,sha256,size", "sha256,size"].includes(Object.keys(s).sort().join()) || (s.commit !== undefined && typeof s.commit !== "string") || typeof s.size !== "number" || typeof s.sha256 !== "string"))
    return "source must be its archive's size and sha256, and the commit when it is a repo's";
  if (!strings(p.command)) return "the command must be a list of words";
  if (p.outputs !== undefined && !strings(p.outputs)) return "outputs must be a list of paths";
  if ((p.env !== undefined && !record(p.env)) || (p.secrets !== undefined && !record(p.secrets))) return "variables must be names and text";
  if (p.image !== undefined && typeof p.image !== "string") return "the image must be a name";
  if ((p.cpus !== undefined && typeof p.cpus !== "number") || (p.maxMinutes !== undefined && typeof p.maxMinutes !== "number")) return "cpus and maxMinutes must be numbers";
  const o = p as unknown as WorkOrder;
  return orderProblem(o, vm) ?? o;
}
