// Reading a release's tarball with no tool: only plain files and folders under "workshop/" are taken;
// ownership, times and mode bits are ignored. A link, a device, a path with "..", or any other kind of entry refuses the whole tarball.

// The words this module prints.
const words = {
  unpackOctal: "a tar header has a number that isn't octal",
  unpackNotGzip: "the tarball isn't gzip",
  unpackTooLarge: "the tarball unpacks larger than Workshop takes",
  unpackEndsEarly: "the tarball ends early",
  unpackChecksum: "a tar header's checksum is wrong",
  unpackNotUstar: "the tarball isn't ustar",
  unpackLongName: "a tar entry uses a long name",
  unpackPaxTooBig: "the tarball's pax header is larger than git writes",
  unpackPaxMore: "the tarball's pax header holds more than a commit id",
  unpackNotPlain: (name: string) => `the tarball holds ${name}, which isn't a plain file or folder`,
  unpackBadPath: (name: string) => `the tarball holds a path Workshop doesn't take: ${name}`,
  unpackFolderSize: "a tar folder has a size",
  unpackTooMany: "the tarball holds more files than Workshop takes",
} as const;

export const MAX_UNPACKED = 300_000_000;
export const MAX_ENTRIES = 20_000;
// A leading dot is taken (the tag's tree holds .github); "." and ".." aren't.
const PART = /^(?!\.\.?$)[A-Za-z0-9_.][A-Za-z0-9._-]{0,99}$/;

export class Refused extends Error {}

const field = (h: Uint8Array, off: number, len: number) => {
  const b = h.subarray(off, off + len);
  const end = b.indexOf(0);
  return new TextDecoder("latin1").decode(end < 0 ? b : b.subarray(0, end));
};
const octal = (h: Uint8Array, off: number, len: number) => {
  const t = field(h, off, len).trim();
  if (!/^[0-7]{1,12}$/.test(t)) throw new Refused(words.unpackOctal);
  return Number.parseInt(t, 8);
};

// The one record git archive writes: "52 comment=<40 hex>\n", or 76 with a 64 hex id.
function gitPaxHeader(b: Uint8Array): boolean {
  const t = new TextDecoder("latin1").decode(b);
  const m = /^(\d{2}) comment=([0-9a-f]{40}|[0-9a-f]{64})\n$/.exec(t);
  return m !== null && Number(m[1]) === t.length;
}

export function readTar(tgz: Uint8Array): { path: string; dir: boolean; data: Uint8Array; mode: number }[] {
  let tar: Uint8Array;
  try {
    tar = Bun.gunzipSync(new Uint8Array(tgz));
  } catch {
    throw new Refused(words.unpackNotGzip);
  }
  if (tar.length > MAX_UNPACKED) throw new Refused(words.unpackTooLarge);
  const out: { path: string; dir: boolean; data: Uint8Array; mode: number }[] = [];
  let off = 0;
  for (;;) {
    if (off + 512 > tar.length) throw new Refused(words.unpackEndsEarly);
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (sum !== octal(h, 148, 8)) throw new Refused(words.unpackChecksum);
    if (field(h, 257, 6) !== "ustar") throw new Refused(words.unpackNotUstar);
    if (field(h, 345, 155) !== "") throw new Refused(words.unpackLongName);
    const type = String.fromCharCode(h[156]!);
    const name = field(h, 0, 100);
    const size = octal(h, 124, 12);
    // git archive of a commit starts with one pax global header holding only the commit's id; it is taken alone and changes no entry.
    if (type === "g" && off === 0 && name === "pax_global_header") {
      if (size > 512 || off + 512 + size > tar.length) throw new Refused(words.unpackPaxTooBig);
      if (!gitPaxHeader(tar.subarray(off + 512, off + 512 + size))) throw new Refused(words.unpackPaxMore);
      off += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    if (type !== "0" && type !== "5") throw new Refused(words.unpackNotPlain(name.replace(/[^\x20-\x7e]/g, "?").slice(0, 80)));
    const parts = name.replace(/\/$/, "").split("/");
    if (parts[0] !== "workshop" || parts.some((p) => !PART.test(p))) throw new Refused(words.unpackBadPath(name.replace(/[^\x20-\x7e]/g, "?").slice(0, 80)));
    if (type === "5" && size !== 0) throw new Refused(words.unpackFolderSize);
    const start = off + 512;
    if (start + size > tar.length) throw new Refused(words.unpackEndsEarly);
    if (parts.length > 1) out.push({ path: parts.slice(1).join("/"), dir: type === "5", data: tar.subarray(start, start + size), mode: octal(h, 100, 8) & 0o777 });
    if (out.length > MAX_ENTRIES) throw new Refused(words.unpackTooMany);
    off = start + Math.ceil(size / 512) * 512;
  }
  return out;
}
