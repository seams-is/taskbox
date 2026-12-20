// The Sparkle feed the release run publishes (release/appcast.ts), the bundle version Sparkle compares, and the
// check that the release's Sparkle key is the one the app pins.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appcast, bundleVersion, feedProblem, feedSignedBy, fill, itemsOf, KEEP, parseSignature, pinnedKey, signedBy } from "../release/appcast.ts";

const REPO = join(import.meta.dir, "..");
const sig = "A".repeat(86) + "==";
const item = (version: string, date = new Date("2026-12-09T10:00:00Z")) => ({ version, zip: `Taskbox-v${version}.zip`, edSignature: sig, length: 1234, date });

describe("the bundle version", () => {
  test("is numeric, a candidate before its release, as Sparkle compares (it reads nothing after a -)", () => {
    expect(bundleVersion("4.0.0-rc.6")).toBe("4.0.0.6");
    expect(bundleVersion("4.0.0-rc.12")).toBe("4.0.0.12");
    expect(bundleVersion("4.0.0")).toBe("4.0.0.10000");
    expect(bundleVersion("4.1.0-rc.1")).toBe("4.1.0.1");
    for (const v of ["4.0", "4.0.0-beta.1", "v4.0.0", "4.0.0-rc.01"]) expect(() => bundleVersion(v)).toThrow();
  });

  test("app/build.sh makes the same one", () => {
    const line = /^bundle_version=\$\(printf '%s\\n' "\$version" \| (sed -E [^\n]*)\)$/m.exec(readFileSync(join(REPO, "app/build.sh"), "utf8"))?.[1];
    expect(line).toBeDefined();
    for (const v of ["4.0.0-rc.6", "4.0.0", "10.2.3-rc.99"]) expect(Bun.spawnSync(["/bin/sh", "-c", line!], { stdin: Buffer.from(`${v}\n`) }).stdout.toString().trim()).toBe(bundleVersion(v));
  });
});

describe("the appcast", () => {
  test("a candidate's item is on the beta channel; a release's on the default one; both arm64 on macOS 26", () => {
    const rc = appcast(item("4.0.0-rc.7"));
    expect(rc).toContain("<sparkle:version>4.0.0.7</sparkle:version>");
    expect(rc).toContain("<sparkle:shortVersionString>4.0.0-rc.7</sparkle:shortVersionString>");
    expect(rc).toContain("<sparkle:channel>beta</sparkle:channel>");
    expect(rc).toContain(`<enclosure url="https://github.com/seams-is/taskbox/releases/download/v4.0.0-rc.7/Taskbox-v4.0.0-rc.7.zip" length="1234" type="application/octet-stream" sparkle:edSignature="${sig}"/>`);
    expect(rc).toContain("<sparkle:minimumSystemVersion>26.0</sparkle:minimumSystemVersion>");
    expect(rc).toContain("<sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>");
    expect(appcast(item("4.0.0"))).not.toContain("sparkle:channel");
  });

  test("adds to what is published, newest first, keeps the last ten, and a version published again replaces its item", () => {
    let feed = appcast(item("4.0.0-rc.7"));
    feed = appcast(item("4.0.0"), feed);
    feed = appcast(item("4.0.1-rc.1"), feed);
    expect([...itemsOf(feed).keys()]).toEqual(["4.0.1.1", "4.0.0.10000", "4.0.0.7"]);
    feed = appcast(item("4.0.0", new Date("2026-12-10T10:00:00Z")), feed);
    expect([...itemsOf(feed).keys()]).toHaveLength(3);
    expect(feed).toContain("Thu, 10 Dec 2026");
    for (let n = 2; n < 20; n++) feed = appcast(item(`4.0.1-rc.${n}`), feed);
    expect([...itemsOf(feed).keys()]).toHaveLength(KEEP);
    expect([...itemsOf(feed).keys()][0]).toBe("4.0.1.19");
    expect(itemsOf("<rss><item>not ours</item></rss>").size).toBe(0);
  });

  test("takes sign_update's line and nothing else", () => {
    expect(parseSignature(`sparkle:edSignature="${sig}" length="1234"\n`)).toEqual({ edSignature: sig, length: 1234 });
    for (const bad of ["", `sparkle:edSignature="${sig}"`, `sparkle:edSignature="x" length="1"`, `sparkle:edSignature="${sig}" length="0"`]) expect(() => parseSignature(bad)).toThrow();
  });
});

describe("the Sparkle key", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const zip = new TextEncoder().encode("an app's zip");

  test("a signature by the pinned key passes; another key's, or other bytes, fail", () => {
    const s = sign(null, zip, privateKey).toString("base64");
    expect(signedBy(zip, s, raw)).toBe(true);
    expect(signedBy(new TextEncoder().encode("another zip"), s, raw)).toBe(false);
    expect(signedBy(zip, sign(null, zip, generateKeyPairSync("ed25519").privateKey).toString("base64"), raw)).toBe(false);
  });

  test("is read from the app's Info.plist; a placeholder pins nothing", () => {
    expect(pinnedKey(`<key>SUPublicEDKey</key><string>${raw}</string>`)).toBe(raw);
    expect(pinnedKey("<key>SUPublicEDKey</key><string>SPARKLE_PUBLIC_KEY</string>")).toBeUndefined();
  });
});

describe("the signed feed", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  // As sign_update writes it (Sparkle's common_cli/Signing.swift): the content, then the signature block.
  const signFeed = (content: string, k = privateKey) => `${content}<!-- sparkle-signatures:\nedSignature: ${sign(null, Buffer.from(content), k).toString("base64")}\nlength: ${Buffer.byteLength(content)}\n-->\n`;

  test("the release run's item is unsigned; publish fills in the zip's signature for that version and length only", () => {
    const unsigned = appcast({ ...item("4.0.0-rc.7"), edSignature: "" }, appcast(item("4.0.0-rc.6")));
    expect(unsigned).toContain('length="1234" type="application/octet-stream" sparkle:edSignature=""/>');
    expect(feedProblem(unsigned, "4.0.0-rc.7")).toContain("isn't signed");
    const filled = fill(unsigned, "4.0.0-rc.7", { edSignature: sig, length: 1234 });
    expect(filled).not.toContain('sparkle:edSignature=""');
    expect(feedProblem(filled, "4.0.0-rc.7")).toBeUndefined();
    expect(() => fill(unsigned, "4.0.0-rc.7", { edSignature: sig, length: 99 })).toThrow();
    expect(() => fill(unsigned, "4.0.0-rc.8", { edSignature: sig, length: 1234 })).toThrow();
    expect(() => fill(filled, "4.0.0-rc.7", { edSignature: sig, length: 1234 })).toThrow();
  });

  test("a published item carried over, as sign_update re-serialized it (\"></enclosure>\"), is signed; the new item is filled in beside it", () => {
    // The served feed's rc.6 item, byte for byte: sign_update writes the empty enclosure with a close tag.
    const rc6 = `<enclosure url="https://github.com/seams-is/taskbox/releases/download/v4.0.0-rc.6/Taskbox-v4.0.0-rc.6.zip" length="41991032" type="application/octet-stream" sparkle:edSignature="Nhe6ICp/dVa+bvW+Hei3geGz92sxhzXq7IZ4shcveCvT1OdERaBzHZ2WV331whqaLxNe97QyQ3SIeFfYw0yhDA=="></enclosure>`;
    const served = (enclosure: string) =>
      `<?xml version="1.0" encoding="utf-8" standalone="yes"?><!-- sparkle-sign-warning:\nIMPORTANT: signed.\n--><rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">\n  <channel>\n    <title>taskbox</title>\n    <link>https://releases.seams.is/taskbox/appcast.xml</link>\n    <item>\n      <title>taskbox 4.0.0-rc.6</title>\n      <link>https://github.com/seams-is/taskbox/releases/tag/v4.0.0-rc.6</link>\n      <pubDate>Fri, 11 Dec 2026 17:36:13 GMT</pubDate>\n      <sparkle:version>4.0.0.6</sparkle:version>\n      <sparkle:shortVersionString>4.0.0-rc.6</sparkle:shortVersionString>\n      <sparkle:channel>beta</sparkle:channel>\n      <sparkle:minimumSystemVersion>26.0</sparkle:minimumSystemVersion>\n      <sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>\n      ${enclosure}\n    </item>\n  </channel>\n</rss><!-- sparkle-signatures:\nedSignature: ${sig}\nlength: 1299\n-->\n`;
    // The release run's draft: the new item unsigned and self-closing, the published one as served.
    const draft = appcast({ ...item("4.0.0-rc.7"), edSignature: "" }, served(rc6));
    expect(draft).toContain(rc6);
    expect(draft).toContain('length="1234" type="application/octet-stream" sparkle:edSignature=""/>');
    expect(feedProblem(draft, "4.0.0-rc.7")).toBe("the item for 4.0.0-rc.7 isn't signed");
    const filled = fill(draft, "4.0.0-rc.7", { edSignature: sig, length: 1234 });
    expect(feedProblem(filled, "4.0.0-rc.7")).toBeUndefined();
    // Signed and re-serialized in turn, as sign_update leaves it: still a feed to sign.
    expect(feedProblem(filled.replaceAll('"/>', '"></enclosure>'), "4.0.0-rc.7")).toBeUndefined();
    // Only those two forms: an unsigned close-tag item, or anything else after the signature, isn't signed.
    for (const e of [rc6.replace(/edSignature="[^"]+"/, 'edSignature=""'), rc6.replace("></enclosure>", ">x</enclosure>"), rc6.replace("></enclosure>", ">"), rc6.replace("></enclosure>", " />")]) {
      expect(feedProblem(fill(appcast({ ...item("4.0.0-rc.7"), edSignature: "" }, served(e)), "4.0.0-rc.7", { edSignature: sig, length: 1234 }), "4.0.0-rc.7")).toBe("the item for 4.0.0-rc.6 isn't signed");
    }
  });

  test("an older version than one already in the feed isn't the newest, so isn't signed", () => {
    expect(feedProblem(appcast(item("4.0.0-rc.6"), appcast(item("4.0.0-rc.7"))), "4.0.0-rc.6")).toContain("isn't the newest");
  });

  test("passes only with the pinned key's signature over exactly the content before the block", () => {
    const feed = appcast(item("4.0.0-rc.7"));
    expect(feedSignedBy(Buffer.from(signFeed(feed)), raw)).toBe(true);
    expect(feedSignedBy(Buffer.from(feed), raw)).toBe(false);
    expect(feedSignedBy(Buffer.from(signFeed(feed, generateKeyPairSync("ed25519").privateKey)), raw)).toBe(false);
    expect(feedSignedBy(Buffer.from(signFeed(feed).replace("4.0.0.7", "4.0.0.9")), raw)).toBe(false);
    expect(feedSignedBy(Buffer.from(`<!-- extra -->${signFeed(feed)}`), raw)).toBe(false);
  });
});
