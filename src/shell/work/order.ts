// A work order: what an item runs. The engine's item says how big it is and where it may run; the order says
// what to do there. It arrives as the item's payload (src/shell/effects.ts), plain JSON, and is checked here.
import { isAbsolute, normalize } from "node:path";
import type { Payload } from "../effects.ts";

export interface WorkOrder {
  // The code, as an archive of a repo at one commit, already on this Mac (packRepo makes one).
  source?: { archive: string; commit: string };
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
  if (o.source && (!isAbsolute(o.source.archive) || !/^[0-9a-f]{7,64}$/.test(o.source.commit))) return "the source must be an archive's full path and a commit";
  if (vm && !o.image) return "a VM needs an image";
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
  const s = p.source as { archive?: unknown; commit?: unknown } | undefined;
  if (s !== undefined && (s === null || typeof s !== "object" || typeof s.archive !== "string" || typeof s.commit !== "string")) return "source must be an archive and a commit";
  if (!strings(p.command)) return "the command must be a list of words";
  if (p.outputs !== undefined && !strings(p.outputs)) return "outputs must be a list of paths";
  if ((p.env !== undefined && !record(p.env)) || (p.secrets !== undefined && !record(p.secrets))) return "variables must be names and text";
  if (p.image !== undefined && typeof p.image !== "string") return "the image must be a name";
  if ((p.cpus !== undefined && typeof p.cpus !== "number") || (p.maxMinutes !== undefined && typeof p.maxMinutes !== "number")) return "cpus and maxMinutes must be numbers";
  const o = p as unknown as WorkOrder;
  return orderProblem(o, vm) ?? o;
}
