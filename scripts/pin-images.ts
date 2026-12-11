// bun scripts/pin-images.ts [--check]: each VM image in versions.json (images) pinned to the digest its tag names on
// the registry today, read without pulling. Writes versions.json, then says what changed; --check only says. Put the
// change in a PR and run a real job on each new image before the release.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Images = Record<string, { tag: string; image: string }>;
type DigestOf = (tag: string) => Promise<string>;

// ghcr.io/OWNER/NAME:TAG's digest: an anonymous pull token, then the manifest's HEAD (an image or a multi-arch index).
export const ghcrDigest: DigestOf = async (tag) => {
  const m = /^ghcr\.io\/([a-z0-9._/-]+):([A-Za-z0-9._-]+)$/.exec(tag);
  if (!m) throw new Error(`${tag} isn't ghcr.io/NAME:TAG`);
  const signal = AbortSignal.timeout(30_000);
  const t = await fetch(`https://ghcr.io/token?scope=repository:${m[1]}:pull`, { signal });
  if (!t.ok) throw new Error(`ghcr.io gave no pull token for ${m[1]} (HTTP ${t.status})`);
  const token = ((await t.json()) as { token?: string }).token;
  const r = await fetch(`https://ghcr.io/v2/${m[1]}/manifests/${m[2]}`, {
    method: "HEAD",
    signal,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" },
  });
  const digest = r.headers.get("docker-content-digest");
  if (!r.ok || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`ghcr.io gave no digest for ${tag} (HTTP ${r.status})`);
  return digest;
};

// The images with each pinned to its tag's digest now, and a line for each that moved.
export async function repin(images: Images, digestOf: DigestOf): Promise<{ images: Images; changed: string[] }> {
  const out: Images = {};
  const changed: string[] = [];
  for (const [name, pin] of Object.entries(images)) {
    const image = `${pin.tag.replace(/:[^:/]+$/, "")}@${await digestOf(pin.tag)}`;
    out[name] = { ...pin, image };
    if (image !== pin.image) changed.push(`${name}: ${pin.image} -> ${image}`);
  }
  return { images: out, changed };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] && args[0] !== "--check")) {
    console.log("usage: bun scripts/pin-images.ts [--check]   (pin each VM image in versions.json to its tag's digest today)");
    process.exit(2);
  }
  const file = join(import.meta.dir, "..", "versions.json");
  const versions = JSON.parse(readFileSync(file, "utf8")) as { images: Images };
  try {
    const { images, changed } = await repin(versions.images, async (tag) => (console.log(`reading ${tag}'s digest ...`), ghcrDigest(tag)));
    if (!changed.length) console.log("every image is pinned to its tag's digest already");
    for (const c of changed) console.log(`  ${c}`);
    if (changed.length && args[0] !== "--check") {
      writeFileSync(file, `${JSON.stringify({ ...versions, images }, null, 2)}\n`);
      console.log("versions.json updated: open a PR, and run a real job on each new image before the release");
    }
    process.exitCode = changed.length && args[0] === "--check" ? 1 : 0;
  } catch (e) {
    console.log(`failed   ${(e as Error).message}. Check the network, then run this again; nothing was changed.`);
    process.exitCode = 1;
  }
}
