// A work order: what an item runs. The engine's item says how big it is and where it may run; the order says
// what to do there. It arrives as the item's payload (src/shell/effects.ts), plain JSON, and is checked here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { Payload } from "../effects.ts";

// The code's archive: the submitting Mac sends its bytes with the item, and the box keeps them in the item's own
// folder under this name. A job never names a path on the box. At most SOURCE_MAX bytes, so it fits one message.
export const SOURCE_FILE = "source.tar";
export const SOURCE_MAX = 128 * 1024;
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// A VM's image is a registry reference, host/path:tag or host/path@sha256:digest, never a VM already on this Mac.
const IMAGE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?(\/[a-z0-9]+([._-][a-z0-9]+)*)+(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})$/;
export const imageProblem = (image: unknown): string | undefined =>
  typeof image === "string" && image.length <= 300 && IMAGE.test(image) ? undefined : "the image must be a registry reference, such as ghcr.io/cirruslabs/ubuntu:latest or one pinned @sha256:";

// The item's archive, as sent: its bytes, checked against the size and hash in the order; or why not.
export function sourceIn(dir: string, s: NonNullable<WorkOrder["source"]>): string | { file: string } {
  const file = join(dir, SOURCE_FILE);
  let b: Buffer;
  try {
    b = readFileSync(file);
  } catch {
    return "the code's archive wasn't sent with the job";
  }
  return b.length === s.size && sha256(b) === s.sha256 ? { file } : "the code's archive doesn't match its size and hash";
}

export interface WorkOrder {
  // The code, as an archive of a repo at one commit (packRepo makes one), sent with the item: see SOURCE_FILE.
  source?: { commit: string; size: number; sha256: string };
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
  if (o.source && (!/^[0-9a-f]{7,64}$/.test(o.source.commit) || !Number.isInteger(o.source.size) || o.source.size < 1 || o.source.size > SOURCE_MAX || !/^[0-9a-f]{64}$/.test(o.source.sha256)))
    return "the source is a commit, and its archive's size and sha256";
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
  if (s !== undefined && (s === null || typeof s !== "object" || Object.keys(s).sort().join() !== "commit,sha256,size" || typeof s.commit !== "string" || typeof s.size !== "number" || typeof s.sha256 !== "string"))
    return "source must be a commit, and its archive's size and sha256";
  if (!strings(p.command)) return "the command must be a list of words";
  if (p.outputs !== undefined && !strings(p.outputs)) return "outputs must be a list of paths";
  if ((p.env !== undefined && !record(p.env)) || (p.secrets !== undefined && !record(p.secrets))) return "variables must be names and text";
  if (p.image !== undefined && typeof p.image !== "string") return "the image must be a name";
  if ((p.cpus !== undefined && typeof p.cpus !== "number") || (p.maxMinutes !== undefined && typeof p.maxMinutes !== "number")) return "cpus and maxMinutes must be numbers";
  const o = p as unknown as WorkOrder;
  return orderProblem(o, vm) ?? o;
}
