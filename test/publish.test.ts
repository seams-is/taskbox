// Publishing a release from the owner's Mac (release/publish.ts), against a fake GitHub, fake Apple tools and a fake
// sign_update with a test key: it checks the draft first, signs only once Enter is pressed, signs nothing a Mac
// wouldn't take, publishes only a feed signed by the key the app pins, and puts that feed up on the release channel.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { feedSignedBy, itemsOf } from "../release/appcast.ts";
import { publish, spawn } from "../release/publish.ts";
import { publishWorld, type World } from "./publish-fixture.ts";

const published = (calls: string[][]) => calls.some((c) => c[1] === "release" && c[2] === "edit");
const signed = (calls: string[][]) => calls.some((c) => c[0] === "sign_update");
const edit = (calls: string[][]) => calls.findIndex((c) => c[1] === "release" && c[2] === "edit");

describe("publish", () => {
  test("spawn shows each stderr line as it comes and keeps it, and keeps stdout apart", async () => {
    const shown: string[] = [];
    const r = await spawn([process.execPath, "-e", 'console.error("one"); console.log("url"); console.error("two")'], (l) => shown.push(l));
    expect(shown).toEqual(["one", "two"]);
    expect(r).toEqual({ code: 0, stdout: "url\n", stderr: "one\ntwo\n" });
  });


  test("checks the draft, shows its changes, signs the zip and the feed, uploads the feed, publishes a candidate as a pre-release, then puts the feed up on the channel", async () => {
    const w = publishWorld();
    expect(await publish(w.d, w.version)).toBe(0);
    const tools = w.calls.filter((c) => c[0]!.startsWith("/usr/")).map((c) => `${c[0]} ${c[1]}`);
    for (const t of ["/usr/bin/codesign --verify", "/usr/sbin/spctl --assess", "/usr/bin/stapler validate", "/usr/sbin/pkgutil --check-signature"]) expect(tools).toContain(t);
    expect(w.calls.find((c) => c[0] === "/usr/bin/codesign")).toContain("--strict");
    expect(w.said).toContain(`${w.tag} is commit ${w.head}`);
    expect(w.said).toContain("  #181 feat: a thing (owner)");
    expect(w.said.some((l) => l.startsWith("  no PR: ddddddd chore: pushed with no PR"))).toBe(true);
    expect(w.said.some((l) => l.includes("wip on the branch") || l.includes("#179"))).toBe(false);
    const feed = w.uploaded["appcast.xml"]!;
    expect(feedSignedBy(Buffer.from(feed), w.pinned.pub)).toBe(true);
    expect(feed).not.toContain('sparkle:edSignature=""');
    expect([...itemsOf(feed).keys()]).toEqual(["4.0.0.7", "4.0.0.6"]);
    expect(feed).toContain(`sparkle:edSignature="${"B".repeat(86)}=="></enclosure>`);
    expect(w.calls.some((c) => c[0] === "sign_update" && c[1] === "--verify")).toBe(true);
    expect(w.calls[edit(w.calls)]).toEqual(["gh", "release", "edit", w.tag, "--draft=false", "--prerelease=true"]);
    // The channel gets the very feed uploaded, from a fresh clone, only once the release (and so its zip) is public.
    expect(w.channel).toEqual([feed]);
    const clone = w.calls.findIndex((c) => c[1] === "repo" && c[2] === "clone");
    expect(clone).toBeGreaterThan(edit(w.calls));
    expect(w.calls.at(-1)).toEqual(["bun", join(w.calls[clone]![4]!, "releases.ts"), "publish", "taskbox", join(w.d.work, "draft", "appcast.xml")]);
    expect(w.said.at(-1)).toContain(`published ${w.tag}`);
    expect(w.said.at(-1)).toContain("releases.seams.is serves its feed (https://github.com/seams-is/releases/pull/7)");
  });

  test("a release is published as a release, not a pre-release", async () => {
    const w = publishWorld({ version: "4.0.0" });
    expect(await publish(w.d, "4.0.0")).toBe(0);
    expect(w.calls[edit(w.calls)]).toEqual(["gh", "release", "edit", "v4.0.0", "--draft=false", "--prerelease=false"]);
  });

  test("signs and publishes nothing for a draft that fails a check, or when Enter isn't pressed", async () => {
    for (const [o, why] of [
      [{ typed: "yes" }, "stopped: nothing was signed or published"],
      [{ missing: "appcast.xml" }, "has no appcast.xml"],
      [{ failTool: "/usr/bin/codesign" }, "isn't signed by taskbox's Developer ID team"],
      [{ failTool: "/usr/sbin/spctl" }, "Gatekeeper refuses the app"],
      [{ failTool: "/usr/bin/stapler" }, "no notarization ticket"],
      [{ appVersion: "4.0.0-rc.6" }, "is 4.0.0-rc.6, not 4.0.0-rc.7"],
      [{ appKey: "B".repeat(43) + "=" }, "pins another Sparkle key"],
      [{ signedFeed: false }, "doesn't require a signed feed"],
    ] as [World, string][]) {
      const w = publishWorld(o);
      expect(await publish(w.d, w.version)).toBe(1);
      expect(w.said.at(-1)).toContain(why);
      expect(signed(w.calls)).toBe(false);
      expect(published(w.calls)).toBe(false);
    }
  });

  test("a Sparkle key in the Keychain other than the pinned one uploads and publishes nothing", async () => {
    const w = publishWorld({ keychainKey: "other" });
    expect(await publish(w.d, w.version)).toBe(1);
    expect(w.said.at(-1)).toContain("isn't the one app/Info.plist pins");
    expect(Object.keys(w.uploaded)).toEqual([]);
    expect(published(w.calls)).toBe(false);
  });

  test("a feed that offers a zip from elsewhere, or isn't the release run's, is never signed", async () => {
    const item = (v: string, url: string, sig: string) =>
      `    <item>\n      <sparkle:version>${v === "4.0.0-rc.7" ? "4.0.0.7" : "4.0.0.6"}</sparkle:version>\n      <sparkle:shortVersionString>${v}</sparkle:shortVersionString>\n      <enclosure url="${url}" length="21" type="application/octet-stream" sparkle:edSignature="${sig}"/>\n    </item>`;
    const ours = (v: string) => `https://github.com/seams-is/taskbox/releases/download/v${v}/Taskbox-v${v}.zip`;
    const wrap = (...items: string[]) => `<rss>\n  <channel>\n${items.join("\n")}\n  </channel>\n</rss>\n`;
    const sig = "A".repeat(86) + "==";
    for (const [feed, why] of [
      [wrap(item("4.0.0-rc.7", ours("4.0.0-rc.7"), ""), item("4.0.0-rc.6", "https://example.com/x.zip", sig)), "doesn't download that release's zip"],
      [wrap(item("4.0.0-rc.7", ours("4.0.0-rc.7"), ""), item("4.0.0-rc.6", ours("4.0.0-rc.6"), "")), "isn't signed"],
      [wrap(item("4.0.0-rc.6", ours("4.0.0-rc.6"), sig)), "no unsigned item for 4.0.0-rc.7"],
    ] as const) {
      const w = publishWorld({ feed });
      expect(await publish(w.d, w.version)).toBe(1);
      expect(w.said.at(-1)).toContain(why);
      expect(Object.keys(w.uploaded)).toEqual([]);
      expect(published(w.calls)).toBe(false);
    }
  });

  test("a channel that doesn't pin the app's key stops it before anything is downloaded or signed", async () => {
    for (const [channelKey, why] of [["none", "pins no key for taskbox"], ["other", "pins another key for taskbox"], ["scheme", "gives taskbox the scheme signed, not sparkle"]] as const) {
      const w = publishWorld({ channelKey });
      expect(await publish(w.d, w.version)).toBe(1);
      expect(w.said.at(-1)).toContain(why);
      expect(w.calls.map((c) => c.slice(1, 3))).toEqual([["api", "repos/seams-is/releases/contents/namespaces.json"]]);
    }
  });

  test("a channel that can't take the feed leaves the release published, and says how to put it up by hand", async () => {
    const w = publishWorld({ channelDown: true });
    expect(await publish(w.d, w.version)).toBe(1);
    expect(published(w.calls)).toBe(true);
    expect(w.said.at(-1)).toContain("is published, but seams-is/releases didn't take its feed");
    expect(w.said.at(-1)).toContain(`gh release download ${w.tag} --repo seams-is/taskbox --pattern appcast.xml`);
    expect(w.said.at(-1)).toContain("bun releases.ts publish taskbox");
  });

  test("run again after a Ctrl-C between uploading the signed feed and publishing: it publishes that feed as it is, signing nothing again", async () => {
    const w = publishWorld({ feedSigned: true });
    expect(await publish(w.d, w.version)).toBe(0);
    expect(signed(w.calls)).toBe(false);
    expect(Object.keys(w.uploaded)).toEqual([]);
    expect(w.said).toContain("the draft's appcast.xml is signed by the pinned key already (an earlier run stopped after uploading it): publishing it as it is");
    expect(published(w.calls)).toBe(true);
    expect(w.channel).toEqual([w.signedFeed]);
  });

  test("run again after a Ctrl-C between publishing and the feed going up: it puts the release's signed feed up, once Enter is pressed", async () => {
    const w = publishWorld({ draft: false, feedSigned: true });
    expect(await publish(w.d, w.version)).toBe(0);
    expect(signed(w.calls)).toBe(false);
    expect(published(w.calls)).toBe(false);
    expect(w.said).toContain(`${w.tag} is published, but seams-is/releases doesn't have its feed yet (an earlier run stopped before it was up)`);
    expect(w.channel).toEqual([w.signedFeed]);

    const stopped = publishWorld({ draft: false, feedSigned: true, typed: "no" });
    expect(await publish(stopped.d, stopped.version)).toBe(1);
    expect(stopped.channel).toEqual([]);
    expect(stopped.said.at(-1)).toContain(`stopped: ${stopped.tag} stays published with no feed`);
  });

  test("run again with the feed's PR open (releases.ts stopped before it set it to merge), it sets it to merge again and opens no other", async () => {
    const w = publishWorld({ draft: false, feedSigned: true, feedPR: true });
    expect(await publish(w.d, w.version)).toBe(0);
    expect(w.channel).toEqual([]);
    expect(w.calls).toContainEqual(["gh", "pr", "merge", "https://github.com/seams-is/releases/pull/8", "--auto", "--squash"]);
  });

  test("run again once the channel has the feed, it does nothing; a published release whose feed isn't signed is never put up", async () => {
    const done = publishWorld({ draft: false, feedSigned: true, channelHas: true });
    expect(await publish(done.d, done.version)).toBe(0);
    expect(done.said.at(-1)).toBe(`${done.tag} is published, and seams-is/releases has its feed: there's nothing to do`);
    expect(done.channel).toEqual([]);

    const unsigned = publishWorld({ draft: false });
    expect(await publish(unsigned.d, unsigned.version)).toBe(1);
    expect(unsigned.said.at(-1)).toContain("isn't a feed for 4.0.0-rc.7 signed by the pinned key");
    expect(unsigned.channel).toEqual([]);
  });

  test("a clone whose app/Info.plist pins no key stops before anything is downloaded", async () => {
    const w = publishWorld();
    expect(await publish({ ...w.d, edKey: undefined }, w.version)).toBe(1);
    expect(w.said.at(-1)).toContain("pins no Sparkle key");
    expect(w.calls).toEqual([]);
  });
});
