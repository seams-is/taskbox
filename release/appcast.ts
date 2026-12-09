// The Sparkle feed (appcast.xml) the release run publishes to GitHub Pages: the new release's item added to the
// items already published, newest first, the last KEEP kept. A candidate's item is on Sparkle's beta channel,
// which only a candidate allows (app/Sources/Updates.swift); a release's is on the default channel.
// bun release/appcast.ts VERSION ZIP "SIGN_UPDATE_OUTPUT" [PUBLISHED_APPCAST] > appcast.xml
import { createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export const REPO = "seams-is/taskbox";
export const FEED = "https://seams-is.github.io/taskbox/appcast.xml";
export const KEEP = 10;
const VERSION = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(?:-rc\.([1-9][0-9]{0,3}))?$/;

// Sparkle compares CFBundleVersion and ignores all after a "-" (SUStandardVersionComparator), so the bundle's
// version is numeric: X.Y.Z.N for X.Y.Z-rc.N and X.Y.Z.10000 for X.Y.Z. app/build.sh makes the same.
export function bundleVersion(version: string): string {
  const m = VERSION.exec(version);
  if (!m) throw new Error(`${version} isn't X.Y.Z or X.Y.Z-rc.N`);
  return `${m[1]}.${m[2]}.${m[3]}.${m[4] ?? "10000"}`;
}

// sign_update's line for an archive: sparkle:edSignature="BASE64" length="BYTES".
export function parseSignature(line: string): { edSignature: string; length: number } {
  const m = /^sparkle:edSignature="([A-Za-z0-9+/]{86}==)" length="([1-9][0-9]{0,9})"$/.exec(line.trim());
  if (!m) throw new Error("sign_update's output isn't an EdDSA signature and length");
  return { edSignature: m[1]!, length: Number(m[2]) };
}

// The EdDSA public key the app pins (app/Info.plist SUPublicEDKey): 32 bytes, base64.
export function pinnedKey(plist: string): string | undefined {
  const k = /<key>SUPublicEDKey<\/key>\s*<string>([A-Za-z0-9+/]{43}=)<\/string>/.exec(plist)?.[1];
  return k && Buffer.from(k, "base64").length === 32 ? k : undefined;
}

// Whether the signature over bytes is by the pinned key, as Sparkle checks it (Ed25519 over the whole archive).
export function signedBy(bytes: Uint8Array, edSignature: string, key: string): boolean {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key, "base64")]);
  return verify(null, bytes, createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(edSignature, "base64"));
}

export interface Item {
  version: string;
  zip: string; // the release asset's name
  edSignature: string;
  length: number;
  date: Date;
}

export function itemXml(i: Item): string {
  const beta = i.version.includes("-rc.");
  const url = `https://github.com/${REPO}/releases/download/v${i.version}/${i.zip}`;
  return [
    "    <item>",
    `      <title>taskbox ${i.version}</title>`,
    `      <link>https://github.com/${REPO}/releases/tag/v${i.version}</link>`,
    `      <pubDate>${i.date.toUTCString()}</pubDate>`,
    `      <sparkle:version>${bundleVersion(i.version)}</sparkle:version>`,
    `      <sparkle:shortVersionString>${i.version}</sparkle:shortVersionString>`,
    ...(beta ? ["      <sparkle:channel>beta</sparkle:channel>"] : []),
    "      <sparkle:minimumSystemVersion>26.0</sparkle:minimumSystemVersion>",
    "      <sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>",
    `      <enclosure url="${url}" length="${i.length}" type="application/octet-stream" sparkle:edSignature="${i.edSignature}"/>`,
    "    </item>",
  ].join("\n");
}

const numeric = (v: string) => v.split(".").map(Number);
const newer = (a: string, b: string) => {
  const x = numeric(a);
  const y = numeric(b);
  for (let k = 0; k < 4; k++) if (x[k] !== y[k]) return (y[k] ?? 0) - (x[k] ?? 0);
  return 0;
};

// The items of a published appcast, by their bundle version. Anything that isn't one this file wrote is dropped.
export function itemsOf(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of xml.matchAll(/ {4}<item>\n[\s\S]*?\n {4}<\/item>/g)) {
    const v = /<sparkle:version>([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)<\/sparkle:version>/.exec(m[0])?.[1];
    if (v) out.set(v, m[0]);
  }
  return out;
}

export function appcast(item: Item, published?: string): string {
  const items = published ? itemsOf(published) : new Map<string, string>();
  items.set(bundleVersion(item.version), itemXml(item));
  const kept = [...items.entries()].sort((a, b) => newer(a[0], b[0])).slice(0, KEEP).map((e) => e[1]);
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">',
    "  <channel>",
    "    <title>taskbox</title>",
    `    <link>${FEED}</link>`,
    ...kept,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}

if (import.meta.main) {
  const [version, zip, signed, published] = process.argv.slice(2);
  if (!version || !zip || !signed) {
    console.error('usage: bun release/appcast.ts VERSION ZIP "SIGN_UPDATE_OUTPUT" [PUBLISHED_APPCAST]');
    process.exit(2);
  }
  const s = parseSignature(signed);
  if (s.length !== statSync(zip).size) throw new Error(`sign_update signed ${s.length} bytes, and ${zip} is ${statSync(zip).size}`);
  const key = pinnedKey(readFileSync(join(import.meta.dir, "..", "app", "Info.plist"), "utf8"));
  if (!key) throw new Error("app/Info.plist pins no Sparkle key (SUPublicEDKey): put generate_keys's public key there in the release PR");
  if (!signedBy(readFileSync(zip), s.edSignature, key)) throw new Error("SPARKLE_ED_KEY isn't the private half of the key app/Info.plist pins (SUPublicEDKey): no Mac would take this update");
  process.stdout.write(appcast({ version, zip: basename(zip), ...s, date: new Date() }, published ? readFileSync(published, "utf8") : undefined));
}
