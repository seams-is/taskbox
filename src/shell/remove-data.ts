// Remove's data: the Tart VMs and images taskbox pulled or made, which Remove everything deletes and Remove
// taskbox, keep my data lists. Only what is provably taskbox's counts: an image pinned by digest in versions.json,
// or a VM named by taskbox's own scheme, now or in an older version. Everything else in ~/.tart is the person's
// and is never touched: it is listed as not taskbox's, left alone.
// rc.7's kept storage (a workspace's saved disk) joins ours here as its own kind, by its own record, so Remove
// everything deletes it and keep my data lists it.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EMBEDDED } from "./embedded.ts";
import { freeBytes, sizeText } from "./limits.ts";
import { say } from "../copy/copy.ts";
import { OWN_VM } from "./work/guard.ts";
import type { Tart } from "./work/tart.ts";

// The VMs older versions named (src/jobs.ts, src/loop.ts, src/tools/base.ts before v4): v3's job VMs and tool bases,
// and v2's job VMs.
const OLDER_VMS = [/^job-j_[0-9abcdefghjkmnpqrstvwxyz]{8}$/, /^base-(macos|linux)-[0-9a-f]{12}-[0-9a-f]{12}$/, /^job-[0-9a-z]{1,12}-[0-9a-f]{6}$/];
export const taskboxVm = (name: string): boolean => OWN_VM.test(name) || OLDER_VMS.some((r) => r.test(name));

// The images taskbox pulls, each by its digest (versions.json images).
export const PINNED: string[] = Object.values((JSON.parse(EMBEDDED["versions.json"]) as { images: Record<string, { image: string }> }).images).map((i) => i.image);

export interface Entry {
  name: string;
  path: string;
  bytes?: number; // the space it takes on disk; undefined when it can't be read
  why?: string; // a pinned image left alone: why
}

export interface Plan {
  ours: Entry[]; // taskbox's: Remove everything deletes them
  notOurs: Entry[]; // the person's, or not provably taskbox's: never touched
  running: string[]; // of ours, those running now: stopped before they are deleted
  unread?: string; // Tart's list couldn't be read: nothing is taskbox's to delete
}

export interface Report extends Plan {
  everything: boolean;
  deleted: Entry[];
  left: Entry[]; // of ours, what couldn't be deleted, with why
  freed?: number; // bytes, as the disk counts them
}

export interface DataDeps {
  tart: Pick<Tart, "list" | "stop" | "delete">;
  tartHome: string; // ~/.tart
  free?(): number | undefined;
  wait?(ms: number): Promise<void>;
}

// Where Tart keeps one: a VM in vms/NAME; an image in cache/OCIs/HOST/PATH/REFERENCE (a tag, or sha256:DIGEST).
export function pathOf(tartHome: string, name: string): string {
  const at = name.indexOf("@");
  if (at > 0) return join(tartHome, "cache", "OCIs", name.slice(0, at), name.slice(at + 1));
  const colon = name.lastIndexOf(":");
  if (name.includes("/") && colon > name.lastIndexOf("/")) return join(tartHome, "cache", "OCIs", name.slice(0, colon), name.slice(colon + 1));
  return join(tartHome, "vms", name);
}

// The blocks it holds, never following a link. A clone shares blocks with its image (APFS), so the space freed
// is read from the disk afterwards, not added up from these.
export function sizeOf(path: string): number | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) return st.blocks * 512;
    return readdirSync(path).reduce((n, f) => n + (sizeOf(join(path, f)) ?? 0), st.blocks * 512);
  } catch {
    return undefined;
  }
}

// What Tart lists, split into taskbox's and the rest. An image is by its repository and tag or digest; a pinned
// image some tag of the same repository may point at is the person's too, so it stays.
export function classify(vms: { Name: string; Running?: boolean }[], tartHome: string, pins: string[] = PINNED): Plan {
  const plan: Plan = { ours: [], notOurs: [], running: [] };
  const names = vms.map((v) => v.Name);
  const tagged = new Set(names.filter((n) => n.includes("/") && !n.includes("@")).map((n) => n.slice(0, n.lastIndexOf(":"))));
  for (const v of vms) {
    const name = v.Name;
    if (typeof name !== "string" || name.includes("..")) continue;
    const entry: Entry = { name, path: pathOf(tartHome, name) };
    const bytes = sizeOf(entry.path);
    if (bytes !== undefined) entry.bytes = bytes;
    const pinned = pins.includes(name);
    const repo = name.split("@")[0]!;
    if (pinned && tagged.has(repo)) plan.notOurs.push({ ...entry, why: say("remove.data-shared", { repo }) });
    else if (pinned || (!name.includes("/") && taskboxVm(name))) {
      plan.ours.push(entry);
      if (v.Running) plan.running.push(name);
    } else plan.notOurs.push(entry);
  }
  return plan;
}

export async function plan(d: DataDeps): Promise<Plan> {
  const list = await d.tart.list().catch(() => undefined);
  if (!list) return { ours: [], notOurs: [], running: [], unread: say("remove.data-unread") };
  return classify(list, d.tartHome);
}

export const total = (es: Entry[]): number => es.reduce((n, e) => n + (e.bytes ?? 0), 0);

// Remove everything: each of taskbox's VMs and images, stopped if it runs, then deleted, saying each step. What
// Tart still lists afterwards is left, with why. Keep my data: the same list, deleted from nothing.
export async function removeData(d: DataDeps, everything: boolean, step: (text: string) => void): Promise<Report> {
  const p = await plan(d);
  const r: Report = { ...p, everything, deleted: [], left: [] };
  if (!everything || !p.ours.length) return r;
  const free = d.free ?? (() => freeBytes(d.tartHome));
  const before = free();
  const why = new Map<string, string>();
  for (const [i, e] of p.ours.entries()) {
    step(say("remove.data-step", { n: String(i + 1), of: String(p.ours.length), size: e.bytes ? sizeText(e.bytes) : "?" }));
    if (p.running.includes(e.name)) await d.tart.stop(e.name).catch(() => undefined);
    const out = await d.tart.delete(e.name).catch((x: Error) => ({ ok: false, stderr: x.message }));
    if (!out.ok) why.set(e.name, out.stderr.trim().slice(0, 200) || say("remove.data-tart-failed"));
  }
  // A warm VM stopping as Remove began can refuse its delete once: one more pass, after a moment.
  let still = new Set((await d.tart.list().catch(() => undefined))?.map((v) => v.Name) ?? p.ours.map((e) => e.name));
  const again = p.ours.filter((e) => still.has(e.name));
  if (again.length) {
    await (d.wait ?? ((ms) => new Promise((ok) => setTimeout(ok, ms))))(5_000);
    for (const e of again) {
      await d.tart.stop(e.name).catch(() => undefined);
      await d.tart.delete(e.name).catch(() => undefined);
    }
    still = new Set((await d.tart.list().catch(() => undefined))?.map((v) => v.Name) ?? again.map((e) => e.name));
  }
  for (const e of p.ours) {
    if (still.has(e.name)) r.left.push({ ...e, why: why.get(e.name) ?? say("remove.data-tart-failed") });
    else r.deleted.push(e);
  }
  const after = free();
  r.freed = before !== undefined && after !== undefined ? Math.max(0, after - before) : total(r.deleted);
  return r;
}
