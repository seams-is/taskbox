// Gives the compiled engine a Mach-O UUID of its own: bun build --compile keeps stock bun's LC_UUID, and macOS keys
// Local Network privacy and the Application Firewall on it, so without this the engine would share those decisions
// with every bun-compiled program on the Mac. The UUID is fixed for every version: one that changes makes the first
// connect after an update fail. Run on the engine before it is signed (app/build.sh): it changes the bytes the
// signature covers. Layout from Apple's <mach-o/loader.h> and <mach-o/fat.h>.
// Usage: bun scripts/engine-uuid.ts FILE
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

// The engine's UUID on arm64, the slice it ships. Never change it.
export const ENGINE_UUID = "BD294761-BF7B-4894-8EE2-EDC03DC6A426";

const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_UUID = 0x1b;
const CPU_TYPE_ARM64 = 0x0100000c; // CPU_TYPE_ARM | CPU_ARCH_ABI64

const bytes = (uuid: string) => Buffer.from(uuid.replace(/-/g, ""), "hex");
export const format = (b: Uint8Array) => Buffer.from(b).toString("hex").toUpperCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");

// The UUID a slice gets: ENGINE_UUID for arm64, and for any other slice one made from it and the slice's CPU, so
// each slice of a universal binary has its own, also fixed.
export function uuidFor(cputype: number, cpusubtype: number): Buffer {
  if (cputype === CPU_TYPE_ARM64) return bytes(ENGINE_UUID);
  const h = createHash("sha256").update(bytes(ENGINE_UUID)).update(`${cputype >>> 0}/${cpusubtype >>> 0}`).digest().subarray(0, 16);
  h[6] = (h[6]! & 0x0f) | 0x50; // RFC 9562 version 5 and variant bits, as a name-based UUID
  h[8] = (h[8]! & 0x3f) | 0x80;
  return h;
}

// Sets LC_UUID in the thin Mach-O at off; its old UUID. Only little-endian 32- and 64-bit images (every Mac's).
function patchSlice(b: Buffer, off: number): Buffer {
  const magic = b.readUInt32LE(off);
  if (magic !== MH_MAGIC && magic !== MH_MAGIC_64) throw new Error(`no little-endian Mach-O header at offset ${off}`);
  const ncmds = b.readUInt32LE(off + 16);
  const sizeofcmds = b.readUInt32LE(off + 20);
  const start = off + (magic === MH_MAGIC_64 ? 32 : 28);
  const end = start + sizeofcmds;
  if (end > b.length) throw new Error("the load commands run past the end of the file");
  let at = start;
  let found: number | undefined;
  for (let i = 0; i < ncmds; i++) {
    if (at + 8 > end) throw new Error("a load command runs past sizeofcmds");
    const cmd = b.readUInt32LE(at);
    const cmdsize = b.readUInt32LE(at + 4);
    if (cmdsize < 8 || at + cmdsize > end) throw new Error(`load command ${i} has a bad size (${cmdsize})`);
    if (cmd === LC_UUID) {
      if (cmdsize !== 24) throw new Error(`LC_UUID has size ${cmdsize}, not 24`);
      if (found !== undefined) throw new Error("more than one LC_UUID");
      found = at + 8;
    }
    at += cmdsize;
  }
  if (found === undefined) throw new Error("no LC_UUID");
  const old = Buffer.from(b.subarray(found, found + 16));
  uuidFor(b.readInt32LE(off + 4), b.readInt32LE(off + 8)).copy(b, found);
  return old;
}

// Sets the engine's UUID in every slice of b, in place; each slice's UUID before.
export function setEngineUuid(b: Buffer): Buffer[] {
  if (b.length < 8) throw new Error("too short for a Mach-O file");
  const magic = b.readUInt32BE(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return [patchSlice(b, 0)];
  const n = b.readUInt32BE(4);
  const size = magic === FAT_MAGIC_64 ? 32 : 20;
  if (8 + n * size > b.length) throw new Error("the fat header runs past the end of the file");
  const olds: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    const a = 8 + i * size;
    const offset = magic === FAT_MAGIC_64 ? Number(b.readBigUInt64BE(a + 8)) : b.readUInt32BE(a + 8);
    olds.push(patchSlice(b, offset));
  }
  return olds;
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file || process.argv.length > 3) {
    console.error("usage: bun scripts/engine-uuid.ts FILE");
    process.exit(2);
  }
  try {
    const b = readFileSync(file);
    const olds = setEngineUuid(b);
    writeFileSync(file, b);
    console.log(`engine UUID ${ENGINE_UUID} (was ${olds.map(format).join(", ")})`);
  } catch (e) {
    console.error(`failed: ${file} isn't an engine whose UUID can be set: ${(e as Error).message}. Report this as a bug in taskbox's build.`);
    process.exit(1);
  }
}
