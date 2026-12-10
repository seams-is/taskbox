// A fake world for release/publish.ts (and the rc.6 bridge, which runs it): a fake GitHub holding the release run's
// draft, fake Apple tools, and a fake sign_update that signs with a test key made here (as sign_update does, the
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
  extraAssets?: string[];
}

const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
const no = (stderr: string): Run => ({ code: 1, stdout: "", stderr });

export function publishWorld(o: World = {}) {
  const version = o.version ?? "4.0.0-rc.7";
  const tag = `v${version}`;
  const pinned = testKey();
  const signer = o.keychainKey === "other" ? testKey() : pinned;
  const zip = new TextEncoder().encode(`the zip of ${version}`);
  const files: Record<string, Uint8Array | string> = {
    [`Taskbox-${tag}.zip`]: zip,
    [`Taskbox-${tag}.pkg`]: "the pkg",
    "appcast.xml": o.feed ?? appcast({ version, zip: `Taskbox-${tag}.zip`, edSignature: "", length: zip.length, date: new Date("2026-12-10T10:00:00Z") }),
  };
  const calls: string[][] = [];
  const said: string[] = [];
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
      const names = [...Object.keys(files), ...(o.extraAssets ?? [])].filter((n) => n !== o.missing);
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
    if (a[0] === "pr" && a[1] === "list") return ok(JSON.stringify(prs));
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

  // sign_update: an archive's line, or the feed signed in place with Sparkle's block; --verify checks the feed.
  const signUpdate = async (a: string[]): Promise<Run> => {
    calls.push(["sign_update", ...a]);
    const file = a.at(-1)!;
    const bytes = readFileSync(file);
    if (a[0] === "--verify") return feedSignedBy(bytes, signer.pub) ? ok("") : no("Error: the signature is invalid");
    if (file.endsWith(".xml")) {
      const at = bytes.lastIndexOf("<!-- sparkle-signatures:");
      const content = at < 0 ? bytes : bytes.subarray(0, at);
      const s = sign(null, content, signer.privateKey).toString("base64");
      writeFileSync(file, Buffer.concat([content, Buffer.from(`<!-- sparkle-signatures:\nedSignature: ${s}\nlength: ${content.length}\n-->\n`)]));
      return ok(`<!-- Updated signature inside ${file} -->\n`);
    }
    return ok(`sparkle:edSignature="${sign(null, bytes, signer.privateKey).toString("base64")}" length="${statSync(file).size}"\n`);
  };

  const d: Deps = { gh, tool, signUpdate, edKey: pinned.pub, work: tmp("taskbox-publish-test-"), out: (l) => said.push(l), ask: async () => o.typed ?? version };
  return { d, calls, said, uploaded, version, tag, pinned, head };
}
