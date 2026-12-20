// Remove everything deletes only what is provably taskbox's in ~/.tart, with a fake Tart in a made-up home: VMs by
// taskbox's names (now and in v2 and v3), images of the repositories versions.json pins (by digest now, by :latest
// before v4.0.0-rc.6). The person's VMs and images are never touched. Keep my data deletes nothing and lists what stays.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify, type DataDeps, pathOf, PINNED, removeData, taskboxVm } from "../src/shell/remove-data.ts";
import { lifecycle, removedDataFile } from "../src/shell/lifecycle.ts";
import { pathsFor } from "../src/shell/store.ts";
import { proofId } from "../src/shell/person.ts";
import type { Fact } from "../src/engine/index.ts";
import { tmp } from "./tmpclean.ts";

const root = tmp("tb-remove-data-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const UBUNTU = PINNED.find((p) => p.includes("/ubuntu@"))!;
const MACOS = PINNED.find((p) => p.includes("/macos-tahoe-base@"))!;

// A made-up ~/.tart holding each VM and image, and a Tart that lists, stops and deletes them, as Tart does.
function fakeTart(names: { Name: string; Running?: boolean }[], o: { refuse?: string[] } = {}) {
  const home = mkdtempSync(join(root, "tart-"));
  const listed = new Map(names.map((n) => [n.Name, { ...n }]));
  for (const n of names) {
    const dir = pathOf(home, n.Name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "disk.img"), Buffer.alloc(64 * 1024, 1));
  }
  const calls: string[] = [];
  const ok = { ok: true, stdout: "", stderr: "", exit: { code: 0 } } as never;
  const tart: DataDeps["tart"] = {
    list: async () => [...listed.values()],
    stop: async (vm) => (calls.push(`stop ${vm}`), ok),
    delete: async (vm) => {
      calls.push(`delete ${vm}`);
      if (o.refuse?.includes(vm)) return { ok: false, stdout: "", stderr: `${vm} is busy`, exit: { code: 1 } } as never;
      listed.delete(vm);
      rmSync(pathOf(home, vm), { recursive: true, force: true });
      return ok;
    },
  };
  return { home, tart, calls, listed, deps: { tart, tartHome: home, free: () => 0, wait: async () => undefined } as DataDeps };
}

const MINE = [
  { Name: "tb-j1", Running: true },
  { Name: "tb-warm-1a2b3c4d" },
  { Name: "job-j_abcdefgh" }, // v3's job VM
  { Name: "base-macos-0123456789ab-0123456789ab" }, // v3's tool base
  { Name: "job-m3x9k2ab-1a2b3c" }, // v2's job VM
  { Name: UBUNTU },
  { Name: MACOS },
  { Name: "ghcr.io/cirruslabs/ubuntu:latest" }, // pulled by tag before v4.0.0-rc.6
  { Name: "ghcr.io/cirruslabs/macos-tahoe-base:latest" },
  { Name: "ghcr.io/cirruslabs/macos-tahoe-xcode:latest" },
  { Name: `ghcr.io/cirruslabs/ubuntu@sha256:${"1".repeat(64)}` }, // a digest an older versions.json pinned
];
const THEIRS = [
  { Name: "my-dev-vm" },
  { Name: "tb" },
  { Name: "job-anything" },
  { Name: "ghcr.io/cirruslabs/macos-sequoia-base:latest" },
  { Name: "ghcr.io/cirruslabs/ubuntu-runner:latest" },
  { Name: "ghcr.io/acme/tool@sha256:" + "a".repeat(64) },
  { Name: "ghcr.io/cirruslabs/ubuntu" }, // a local VM someone named so: no tag, not an image
];

describe("which VMs and images are taskbox's", () => {
  test("taskbox's names, now and in v2 and v3; nothing else", () => {
    for (const n of ["tb-j1", "tb-warm-1a2b3c4d", "job-j_abcdefgh", "base-linux-0123456789ab-0123456789ab", "job-m3x9k2ab-1a2b3c"]) expect(taskboxVm(n)).toBe(true);
    for (const n of ["tb", "my-vm", "job-anything", "job-j_ABCDEFGH", "base-macos-xyz", "tb-../x"]) expect(taskboxVm(n)).toBe(false);
  });

  test("taskbox's images, pinned and old, are taskbox's; the person's VMs and other images aren't", () => {
    const t = fakeTart([...MINE, ...THEIRS]);
    const p = classify([...MINE, ...THEIRS], t.home);
    expect(p.ours.map((e) => e.name).sort()).toEqual(MINE.map((m) => m.Name).sort());
    expect(p.notOurs.map((e) => e.name).sort()).toEqual(THEIRS.map((m) => m.Name).sort());
    expect(p.running).toEqual(["tb-j1"]);
    expect(p.ours.find((e) => e.name === "tb-j1")).toMatchObject({ path: join(t.home, "vms", "tb-j1"), bytes: expect.any(Number) });
    expect(p.ours.find((e) => e.name === UBUNTU)!.path).toBe(join(t.home, "cache", "OCIs", UBUNTU.split("@")[0]!, UBUNTU.split("@")[1]!));
  });

  test("an upgraded Mac: the :latest images an older release pulled go with the pinned ones", () => {
    const tag = `${MACOS.split("@")[0]}:latest`;
    const p = classify([{ Name: MACOS }, { Name: tag }], mkdtempSync(join(root, "tag-")));
    expect(p.ours.map((e) => e.name).sort()).toEqual([MACOS, tag].sort());
    expect(p.ours.find((e) => e.name === tag)!.path).toEndWith(join("cache", "OCIs", "ghcr.io", "cirruslabs", "macos-tahoe-base", "latest"));
    expect(p.notOurs).toEqual([]);
  });
});

describe("Remove's data step", () => {
  test("Remove everything: stops what runs, deletes each of taskbox's, says each step, never touches the rest", async () => {
    const t = fakeTart([...MINE, ...THEIRS]);
    const steps: string[] = [];
    const r = await removeData(t.deps, true, (s) => steps.push(s));
    expect(r.deleted.map((e) => e.name).sort()).toEqual(MINE.map((m) => m.Name).sort());
    expect(r.left).toEqual([]);
    expect(t.calls.indexOf("stop tb-j1")).toBeLessThan(t.calls.indexOf("delete tb-j1"));
    for (const n of THEIRS) expect(t.calls.some((c) => c.endsWith(` ${n.Name}`))).toBe(false);
    expect([...t.listed.keys()].sort()).toEqual(THEIRS.map((m) => m.Name).sort());
    expect(steps).toHaveLength(MINE.length);
    expect(steps[0]).toMatch(new RegExp(`^deleting taskbox's VMs and images: 1 of ${MINE.length} \\(\\d+ (KB|MB)\\)$`));
  });

  test("keep my data: nothing deleted, taskbox's listed with sizes and paths", async () => {
    const t = fakeTart([...MINE, ...THEIRS]);
    const r = await removeData(t.deps, false, () => undefined);
    expect(t.calls).toEqual([]);
    expect(r).toMatchObject({ everything: false, deleted: [], left: [] });
    expect(r.ours).toHaveLength(MINE.length);
  });

  test("one Tart won't delete is left, with Tart's words, after one more try", async () => {
    const t = fakeTart(MINE, { refuse: ["tb-warm-1a2b3c4d"] });
    const r = await removeData(t.deps, true, () => undefined);
    expect(r.left).toEqual([expect.objectContaining({ name: "tb-warm-1a2b3c4d", why: "tb-warm-1a2b3c4d is busy" })]);
    expect(t.calls.filter((c) => c === "delete tb-warm-1a2b3c4d")).toHaveLength(2);
  });

  test("Tart's list unread: nothing deleted, and why", async () => {
    const t = fakeTart(MINE);
    const r = await removeData({ ...t.deps, tart: { ...t.tart, list: async () => undefined } }, true, () => undefined);
    expect(t.calls).toEqual([]);
    expect(r.unread).toMatch(/nothing in ~\/\.tart was deleted/);
  });
});

describe("run-removal", () => {
  test("waits for work to end, deletes, writes what it did for the app, then removal-done", async () => {
    const t = fakeTart([...MINE, ...THEIRS]);
    const paths = pathsFor(mkdtempSync(join(root, "home-")));
    mkdirSync(paths.dir, { recursive: true });
    let ending = 2;
    const facts: Fact[] = [];
    const l = lifecycle({ paths, unregister: async () => undefined, log: () => undefined, notify: () => undefined, data: t.deps, ending: () => ending, wait: async () => void (ending -= 1) });
    await l.handle({ do: "run-removal", everything: true }, (f) => facts.push(f));
    expect(facts[0]).toEqual({ type: "removal-step", text: "waiting for 2 jobs or services to end" });
    expect(facts.at(-1)).toEqual({ type: "removal-done" });
    const saved = JSON.parse(readFileSync(removedDataFile(paths), "utf8"));
    expect(saved.everything).toBe(true);
    expect(saved.deleted).toHaveLength(MINE.length);
    expect(saved.notOurs).toHaveLength(THEIRS.length);
    expect((await l.plan!()).ours).toEqual([]);
  });
});

test("Remove everything's yes is its own: a yes to keeping the data never deletes it", () => {
  const box = "machine_" + "a".repeat(32);
  const by = { machine: box, at: 0 };
  expect(proofId({ type: "remove", by }, box)).toBe(box);
  expect(proofId({ type: "remove", by, everything: true }, box)).toBe(`${box};everything`);
});
