// A fake world for release/publish.ts: a fake GitHub holding the release run's
// draft and the release channel's namespaces.json, the channel's releases.ts faked, fake Apple tools, and a fake sign_update that signs with a test key made here (as sign_update does, the
// feed's signature appended as Sparkle's own block). No Keychain, no real key and no real tool is touched.
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appcast, feedSignedBy } from "../release/appcast.ts";
import type { Deps, Run } from "../release/publish.ts";
import { TEAM } from "../src/shell/update/app.ts";
import { tmp } from "./tmpclean.ts";

export const testKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { pub: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"), privateKey };
};

export interface World {
  version?: string;
  draft?: boolean;
  missing?: string; // an asset the draft lacks
  failTool?: string; // the full path of an Apple tool that refuses
  appVersion?: string;
  appKey?: string; // the app's SUPublicEDKey, when not the pinned one
  signedFeed?: boolean; // the app's SURequireSignedFeed
  keychainKey?: "other"; // the login Keychain holds another Sparkle key
  typed?: string;
  feed?: string; // the draft's appcast.xml, when not the one the release run writes
  channelKey?: "none" | "other" | "scheme"; // seams-is/releases' namespaces.json for taskbox: no key, another key, or another scheme
  channelDown?: boolean; // the channel can't be cloned
  feedSigned?: boolean; // the release's appcast.xml is signed already, as an earlier run uploaded it
  channelHas?: boolean; // the channel's main has this version's feed
  feedPR?: boolean; // an open PR on the channel puts this version's feed up
}

const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
const no = (stderr: string): Run => ({ code: 1, stdout: "", stderr });

export function publishWorld(o: World = {}) {
  const version = o.version ?? "4.0.0-rc.7";
  const tag = `v${version}`;
  const pinned = testKey();
  const signer = o.keychainKey === "other" ? testKey() : pinned;
  const zip = new TextEncoder().encode(`the zip of ${version}`);
  // The feed published before: its item as sign_update re-serialized it, with a close tag (see the fake below).
  const before = appcast({ version: "4.0.0-rc.6", zip: "Taskbox-v4.0.0-rc.6.zip", edSignature: "B".repeat(86) + "==", length: 41991032, date: new Date("2026-12-09T10:00:00Z") }).replaceAll('"/>', '"></enclosure>');
  // The feed as publish.ts leaves it: the zip's item signed, then the whole feed, re-serialized, with Sparkle's block.
  const content = Buffer.from(appcast({ version, zip: `Taskbox-${tag}.zip`, edSignature: sign(null, zip, pinned.privateKey).toString("base64"), length: zip.length, date: new Date("2026-12-10T10:00:00Z") }, before).replaceAll('"/>', '"></enclosure>'));
  const signedFeed = Buffer.concat([content, Buffer.from(`<!-- sparkle-signatures:\nedSignature: ${sign(null, content, pinned.privateKey).toString("base64")}\nlength: ${content.length}\n-->\n`)]).toString("utf8");
  const files: Record<string, Uint8Array | string> = {
    [`Taskbox-${tag}.zip`]: zip,
    [`Taskbox-${tag}.pkg`]: "the pkg",
    "appcast.xml": o.feed ?? (o.feedSigned ? signedFeed : undefined) ?? appcast({ version, zip: `Taskbox-${tag}.zip`, edSignature: "", length: zip.length, date: new Date("2026-12-10T10:00:00Z") }, before),
  };
  const calls: string[][] = [];
  const said: string[] = [];
  const channel: string[] = []; // the feeds the channel's releases.ts was given, as they were then
  const uploaded: Record<string, string> = {};
  const head = "c".repeat(40);
  const prs = [
    { number: 181, title: "feat: a thing", author: { login: "owner" }, mergeCommit: { oid: head } },
    { number: 179, title: "fix: before the last release", author: { login: "owner" }, mergeCommit: { oid: "9".repeat(40) } },
  ];
  // main since the last release: a pushed commit, then #181's merge (whose branch commit isn't main's own).
  const compare = [`${"d".repeat(40)}\t${"b".repeat(40)}\tchore: pushed with no PR`, `${"e".repeat(40)}\t${"d".repeat(40)}\twip on the branch`, `${head}\t${"d".repeat(40)}\tMerge pull request #181`].join("\n");

  const gh = async (a: string[]): Promise<Run> => {
    calls.push(["gh", ...a]);
    if (a[0] === "release" && a[1] === "view") {
      const names = Object.keys(files).filter((n) => n !== o.missing);
      return ok(JSON.stringify({ isDraft: o.draft ?? true, assets: names.map((name) => ({ name })) }));
    }
    if (a[0] === "release" && a[1] === "download") {
      const dir = a[a.indexOf("--dir") + 1]!;
      for (let k = 0; k < a.length; k++) if (a[k] === "--pattern" && a[k + 1]! in files) writeFileSync(join(dir, a[k + 1]!), files[a[k + 1]!]!);
      return ok();
    }
    if (a[0] === "release" && a[1] === "list") return ok("v4.0.0-rc.6\n");
    if (a[0] === "release" && a[1] === "upload") {
      uploaded[a[3]!.split("/").pop()!] = readFileSync(a[3]!, "utf8");
      return ok();
    }
    if (a[0] === "release" && a[1] === "edit") return ok();
    if (a[0] === "api" && a[1]!.includes("/commits/")) return ok(`${head}\n`);
    if (a[0] === "api" && a.includes("--paginate")) return ok(`${compare}\n`);
    if (a[0] === "api" && a[1]!.includes("/compare/")) return ok(`${"b".repeat(40)}\n`);
    if (a[0] === "api" && a[1]!.startsWith("repos/seams-is/releases/contents/site/taskbox/appcast.xml?ref=")) {
      const onMain = a[1]!.endsWith("?ref=main");
      return onMain && !o.channelHas ? no("gh: Not Found (HTTP 404)") : ok(`${Buffer.from(signedFeed).toString("base64")}\n`);
    }
    if (a[0] === "pr" && a[1] === "list" && a.includes("seams-is/releases")) return ok(JSON.stringify(o.feedPR ? [{ number: 8, url: "https://github.com/seams-is/releases/pull/8", headRefName: "publish/taskbox-0123456789ab", headRefOid: "f".repeat(40) }] : []));
    if (a[0] === "pr" && a[1] === "merge") return ok();
    if (a[0] === "pr" && a[1] === "list") return ok(JSON.stringify(prs));
    if (a[0] === "api" && a[1] === "repos/seams-is/releases/contents/namespaces.json") {
      const keys = { taskbox: { scheme: o.channelKey === "scheme" ? "signed" : "sparkle", key: o.channelKey === "none" ? "" : o.channelKey === "other" ? testKey().pub : pinned.pub } };
      return ok(`${Buffer.from(JSON.stringify(keys)).toString("base64")}\n`);
    }
    if (a[0] === "repo" && a[1] === "clone" && a[2] === "seams-is/releases") return o.channelDown ? no("Could not resolve to a Repository") : (mkdirSync(a[3]!, { recursive: true }), ok());
    return no(`the fake gh doesn't know ${a.join(" ")}`);
  };

  const plist: Record<string, string> = {
    CFBundleShortVersionString: o.appVersion ?? version,
    SUPublicEDKey: o.appKey ?? pinned.pub,
    SURequireSignedFeed: o.signedFeed === false ? "false" : "true",
    SUSignedFeedFailureExpirationInterval: "0",
  };
  const tool = async (path: string, a: string[]): Promise<Run> => {
    calls.push([path, ...a]);
    if (path === o.failTool) return no(`${path}: rejected`);
    if (path === "/usr/bin/ditto") {
      mkdirSync(join(a[3]!, "Taskbox.app", "Contents"), { recursive: true });
      return ok();
    }
    if (path === "/usr/bin/plutil") return a[1]! in plist ? ok(`${plist[a[1]!]}\n`) : no("No value at that key path");
    if (path === "/usr/sbin/pkgutil") return ok(`Package "x.pkg":\n   Status: signed by a developer certificate issued by Apple for distribution\n   Notarization: trusted by the Apple notary service\n   1. Developer ID Installer: Someone (${TEAM})\n`);
    return ok();
  };

  // sign_update: an archive's line, or the feed re-serialized and signed in place with Sparkle's block; --verify checks the feed.
  const signUpdate = async (a: string[]): Promise<Run> => {
    calls.push(["sign_update", ...a]);
    const file = a.at(-1)!;
    const bytes = readFileSync(file);
    if (a[0] === "--verify") return feedSignedBy(bytes, signer.pub) ? ok("") : no("Error: the signature is invalid");
    if (file.endsWith(".xml")) {
      const at = bytes.lastIndexOf("<!-- sparkle-signatures:");
      // sign_update re-serializes the feed with XMLDocument (addSignWarningToAppcast): an empty enclosure gets a close tag.
      const content = at < 0 ? Buffer.from(bytes.toString("utf8").replaceAll('"/>', '"></enclosure>')) : bytes.subarray(0, at);
      const s = sign(null, content, signer.privateKey).toString("base64");
      writeFileSync(file, Buffer.concat([content, Buffer.from(`<!-- sparkle-signatures:\nedSignature: ${s}\nlength: ${content.length}\n-->\n`)]));
      return ok(`<!-- Updated signature inside ${file} -->\n`);
    }
    return ok(`sparkle:edSignature="${sign(null, bytes, signer.privateKey).toString("base64")}" length="${statSync(file).size}"\n`);
  };

  // The channel's releases.ts: checks the signature as it does, opens a PR, and returns once it is live.
  const bun = async (a: string[]): Promise<Run> => {
    calls.push(["bun", ...a]);
    if (!a[0]!.endsWith("/releases/releases.ts") || a[1] !== "publish" || a[2] !== "taskbox") return no(`the fake bun doesn't know ${a.join(" ")}`);
    const bytes = readFileSync(a[3]!);
    if (!feedSignedBy(bytes, pinned.pub)) return no(`${a[3]} isn't signed by taskbox's key in namespaces.json`);
    channel.push(bytes.toString("utf8"));
    return ok("https://github.com/seams-is/releases/pull/7\n");
  };

  const d: Deps = { gh, tool, signUpdate, bun, edKey: pinned.pub, work: tmp("taskbox-publish-test-"), out: (l) => said.push(l), ask: async () => o.typed ?? "" };
  return { d, calls, said, uploaded, channel, version, tag, pinned, head, signedFeed };
}
