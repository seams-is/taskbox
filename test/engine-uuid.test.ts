// The compiled engine carries its own fixed Mach-O UUID, not stock bun's (scripts/engine-uuid.ts), set before
// app/build.sh signs it. Checked on hand-made Mach-O files and on a real bun-compiled binary, read back with Apple's tools.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_UUID, format, setEngineUuid, uuidFor } from "../scripts/engine-uuid.ts";

const REPO = join(import.meta.dir, "..");
const ARM64 = 0x0100000c;
const X86_64 = 0x01000007;
const OLD = Buffer.alloc(16, 0xab);

// A thin 64-bit Mach-O: a header, an LC_SEGMENT_64-sized filler command, then LC_UUID (unless uuid is false).
function thin(cputype: number, uuid = true): Buffer {
  const cmds = [Buffer.alloc(72)];
  cmds[0]!.writeUInt32LE(0x19, 0), cmds[0]!.writeUInt32LE(72, 4);
  if (uuid) {
    const u = Buffer.alloc(24);
    u.writeUInt32LE(0x1b, 0), u.writeUInt32LE(24, 4), OLD.copy(u, 8);
    cmds.push(u);
  }
  const h = Buffer.alloc(32);
  h.writeUInt32LE(0xfeedfacf, 0), h.writeInt32LE(cputype, 4), h.writeUInt32LE(2, 12);
  h.writeUInt32LE(cmds.length, 16), h.writeUInt32LE(cmds.reduce((n, c) => n + c.length, 0), 20);
  return Buffer.concat([h, ...cmds, Buffer.alloc(64)]);
}

// A universal binary of slices, with 32-bit or 64-bit fat_arch entries, each slice at a 4096-byte boundary.
function fat(slices: Buffer[], wide: boolean): Buffer {
  const size = wide ? 32 : 20;
  const head = Buffer.alloc(4096);
  head.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0), head.writeUInt32BE(slices.length, 4);
  const parts: Buffer[] = [head];
  let offset = 4096;
  slices.forEach((s, i) => {
    const a = 8 + i * size;
    head.writeInt32BE(s.readInt32LE(4), a);
    if (wide) head.writeBigUInt64BE(BigInt(offset), a + 8), head.writeBigUInt64BE(BigInt(s.length), a + 16);
    else head.writeUInt32BE(offset, a + 8), head.writeUInt32BE(s.length, a + 12);
    const padded = Buffer.alloc(Math.ceil(s.length / 4096) * 4096);
    s.copy(padded);
    parts.push(padded);
    offset += padded.length;
  });
  return Buffer.concat(parts);
}

const uuidAt = (b: Buffer, sliceOff: number) => format(b.subarray(sliceOff + 32 + 72 + 8, sliceOff + 32 + 72 + 24));

describe("the engine's UUID", () => {
  test("a thin arm64 engine gets ENGINE_UUID, and says what it had", () => {
    const b = thin(ARM64);
    expect(setEngineUuid(b).map(format)).toEqual([format(OLD)]);
    expect(uuidAt(b, 0)).toBe(ENGINE_UUID);
    // Again: the same UUID, nothing else changed.
    const once = Buffer.from(b);
    setEngineUuid(b);
    expect(b.equals(once)).toBe(true);
  });

  for (const wide of [false, true]) {
    test(`each slice of a universal binary gets its own fixed UUID (${wide ? "fat_arch_64" : "fat_arch"})`, () => {
      const b = fat([thin(X86_64), thin(ARM64)], wide);
      expect(setEngineUuid(b)).toHaveLength(2);
      expect(uuidAt(b, 4096 + 4096)).toBe(ENGINE_UUID);
      const x86 = uuidAt(b, 4096);
      expect(x86).toBe(format(uuidFor(X86_64, 0)));
      expect(x86).not.toBe(ENGINE_UUID);
      expect(x86).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
    });
  }

  test("a file with no LC_UUID, or not Mach-O at all, is refused and left as it was", () => {
    const none = thin(ARM64, false);
    const before = Buffer.from(none);
    expect(() => setEngineUuid(none)).toThrow("no LC_UUID");
    expect(none.equals(before)).toBe(true);
    expect(() => setEngineUuid(Buffer.from("#!/bin/sh\necho hi\n"))).toThrow("Mach-O");
  });

  test("a real bun-compiled binary gets taskbox's UUID, not bun's, as Apple's tools read it", () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-uuid-"));
    writeFileSync(join(dir, "main.ts"), "console.log(1);\n");
    const out = join(dir, "engine");
    const built = Bun.spawnSync([process.execPath, "build", "--compile", join(dir, "main.ts"), "--outfile", out], { stdout: "pipe", stderr: "pipe" });
    expect(built.exitCode).toBe(0);
    const uuid = (f: string) => {
      const r = Bun.spawnSync(["/usr/bin/dwarfdump", "--uuid", f], { stdout: "pipe", stderr: "pipe" });
      return r.stdout.toString().match(/UUID: ([0-9A-F-]{36}) \(arm64\)/)?.[1];
    };
    const buns = uuid(process.execPath);
    expect(buns).toBeDefined();
    expect(uuid(out)).toBe(buns!); // what bun --compile does on its own

    const r = Bun.spawnSync([process.execPath, join(REPO, "scripts", "engine-uuid.ts"), out], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain(`was ${buns}`);
    expect(uuid(out)).toBe(ENGINE_UUID);
    expect(ENGINE_UUID).not.toBe(buns!);
    const otool = Bun.spawnSync(["/usr/bin/otool", "-l", out], { stdout: "pipe" }).stdout.toString();
    expect(otool).toMatch(new RegExp(`cmd LC_UUID\\n\\s+cmdsize 24\\n\\s+uuid ${ENGINE_UUID}`));
  }, 60_000);

  test("app/build.sh sets it on the engine it ships, after the engine is in place and before anything is signed", () => {
    const build = readFileSync(join(REPO, "app", "build.sh"), "utf8");
    const set = build.indexOf('"$bun" "$repo/scripts/engine-uuid.ts" "$app/Contents/Helpers/taskbox"');
    expect(set).toBeGreaterThan(build.indexOf('--outfile "$app/Contents/Helpers/taskbox"'));
    expect(set).toBeGreaterThan(build.indexOf('cp "$ENGINE" "$app/Contents/Helpers/taskbox"'));
    expect(set).toBeLessThan(build.indexOf("/usr/bin/codesign"));
  });
});
