// Workshop's own VM images are pinned by digest in versions.json: a VM runs exactly the image the release was
// tested with, never whatever a tag points at today. A person's own --image runs as they gave it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER_IMAGE } from "../src/shell/hub.ts";
import { DEFAULT_IMAGES, IMAGES, imageProblem } from "../src/shell/work/order.ts";
import { item, rig } from "./work-fake.ts";

const PINNED = /^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$/;
const repoOf = (ref: string) => ref.replace(/(@sha256:[0-9a-f]{64}|:[A-Za-z0-9_][A-Za-z0-9._-]*)$/, "");

describe("Workshop's own images", () => {
  test("every image versions.json pins is a digest, never a bare tag or :latest, read from the tag it names", () => {
    const pins = (JSON.parse(readFileSync(join(import.meta.dir, "..", "versions.json"), "utf8")) as { images: Record<string, { tag: string; image: string }> }).images;
    expect(Object.keys(pins).sort()).toEqual(["linux", "macos", "macosXcode"]);
    for (const [name, p] of Object.entries(pins)) {
      expect(p.image, `versions.json images.${name}`).toMatch(PINNED);
      expect(imageProblem(p.image)).toBeUndefined();
      expect(repoOf(p.tag), `versions.json images.${name}: its tag and image name different repositories`).toBe(repoOf(p.image));
    }
  });

  test("every default a job, a service or a GitHub runner VM uses is one of those digests", () => {
    const defaults = [...Object.values(DEFAULT_IMAGES), ...Object.values(RUNNER_IMAGE)];
    const pinned = new Set(Object.values(IMAGES).map((p) => p.image));
    for (const image of defaults) {
      expect(image).toMatch(PINNED);
      expect(image).not.toContain(":latest");
      expect(pinned.has(image)).toBe(true);
    }
  });

  test("Workshop pulls and clones exactly the pinned digest, and a digest already here is used without a pull", async () => {
    const r = rig();
    r.items.set("j1", item("j1", { kind: "linux", memoryGB: 2 }));
    r.orders.set("j1", { image: DEFAULT_IMAGES.linux, command: ["make"] });
    await r.work.handle({ do: "start-item", id: "j1", vm: "wk-j1" });
    await r.mac.advance(1_000);
    expect(r.mac.tartArgvs("pull").map((a) => a.slice(2))).toEqual([[DEFAULT_IMAGES.linux]]);
    expect(r.mac.tartArgvs("clone").map((a) => a[2])).toEqual([DEFAULT_IMAGES.linux]);

    r.items.set("j2", item("j2", { kind: "linux", memoryGB: 2 }));
    r.orders.set("j2", { image: DEFAULT_IMAGES.linux, command: ["make"] });
    await r.work.handle({ do: "start-item", id: "j2", vm: "wk-j2" });
    await r.mac.advance(1_000);
    expect(r.mac.tartArgvs("pull")).toHaveLength(1);
    expect(r.mac.tartArgvs("clone").map((a) => a[2])).toEqual([DEFAULT_IMAGES.linux, DEFAULT_IMAGES.linux]);
  });
});
