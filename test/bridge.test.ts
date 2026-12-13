// The rc.6 bridge (release/bridge.ts) against a fake GitHub and a fake ssh-keygen sign: it signs only the draft's
// own statement, once the owner types the version, and publishes only a signature rc.5 takes (the real
// ssh-keygen verify, with the presence flag). It also runs release/publish.ts's checks and Sparkle signing, against
// that file's fakes (test/publish-fixture.ts), so rc.6 is one owner command.
import { expect, test } from "bun:test";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridge, bridgeNotes, type Deps, type Run } from "../release/bridge.ts";
import { NAMESPACE, statementText } from "../src/release.ts";
import { feedSignedBy } from "../release/appcast.ts";
import { publishWorld, type World } from "./publish-fixture.ts";
import { realKeygen, sha, statementFor } from "./release-fixture.ts";
import { keyPair, sshsig } from "./sshsig.ts";
import { tmp } from "./tmpclean.ts";

const V = "4.0.0-rc.6";
const PKG = new TextEncoder().encode("the pkg");
const REVOKES = new TextEncoder().encode('{"v":1,"transitions":[]}\n');

function world(o: { flags?: number; typed?: string; pkg?: Uint8Array; tagAt?: string; draft?: boolean; publish?: World } = {}) {
  const key = keyPair();
  const draft = tmp("taskbox-bridge-draft-");
  const p = publishWorld({ version: V, draft: o.draft, typed: o.typed, extraAssets: ["statement.json", "signers-revokes.json"], ...o.publish });
  const work = p.d.work;
  const s = statementFor(V, { commit: p.head, assets: { [`Workshop-v${V}.pkg`]: sha(PKG), "signers-revokes.json": sha(REVOKES) } });
  writeFileSync(join(draft, "statement.json"), statementText(s));
  writeFileSync(join(draft, `Workshop-v${V}.pkg`), o.pkg ?? PKG);
  writeFileSync(join(draft, "signers-revokes.json"), REVOKES);
  const calls = p.calls;
  const said = p.said;
  const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
  const d: Deps = {
    ...p.d,
    gh: async (a) => {
      if (a[0] === "release" && a[1] === "download" && a[4] === work) {
        calls.push(["gh", ...a]);
        for (const n of ["statement.json", "signers-revokes.json", `Workshop-v${V}.pkg`]) copyFileSync(join(draft, n), join(a[4]!, n));
        return ok();
      }
      if (a[0] === "api" && o.tagAt) {
        calls.push(["gh", ...a]);
        return ok(`${o.tagAt}\n`);
      }
      return p.d.gh(a);
    },
    keygen: async (a) => {
      calls.push(["ssh-keygen", ...a]);
      const file = a.at(-1)!;
      writeFileSync(`${file}.sig`, sshsig(key, new Uint8Array(await Bun.file(file).arrayBuffer()), { namespace: NAMESPACE, flags: o.flags ?? 0x05 }));
      return ok();
    },
    verify: realKeygen,
    pinned: key.line,
    key: "/k",
  };
  return { d, calls, said, p };
}

const published = (calls: string[][]) => calls.some((c) => c[0] === "gh" && c[2] === "edit");

test("signs the draft's statement, checks it as rc.5 will, signs the zip and feed for Sparkle, uploads both and publishes the draft as a pre-release", async () => {
  const w = world();
  expect(await bridge(w.d, V)).toBe(0);
  expect(w.said.some((l) => l.includes(V))).toBe(true);
  expect(w.calls.find((c) => c[0] === "ssh-keygen")).toEqual(["ssh-keygen", "-Y", "sign", "-n", "taskbox-release", "-f", "/k", join(w.d.work, "statement.json")]);
  expect(w.calls.some((c) => c[0] === "/usr/bin/codesign")).toBe(true);
  expect(w.calls.filter((c) => c[0] === "gh" && c[2] === "upload").map((c) => c[4])).toEqual([join(w.d.work, "draft", "appcast.xml"), join(w.d.work, "statement.json.sig")]);
  expect(feedSignedBy(Buffer.from(w.p.uploaded["appcast.xml"]!), w.p.pinned.pub)).toBe(true);
  const edit = w.calls.findIndex((c) => c[0] === "gh" && c[2] === "edit");
  expect(w.calls[edit]).toEqual(["gh", "release", "edit", `v${V}`, "--draft=false", "--prerelease=true", "--notes", bridgeNotes(V)]);
  // Then the release channel gets the same signed feed.
  expect(w.calls.at(-1)![0]).toBe("bun");
  expect(w.p.channel).toEqual([w.p.uploaded["appcast.xml"]!]);
  expect(w.said).toContain("  PR: https://github.com/seams-is/releases/pull/7 (merges itself once its CI has checked the signature, then deploys)");
  // A Mac on rc.5 reached only remotely: the exact command, at the path rc.5 stages the pkg, then a login there.
  const remote = `sudo installer -pkg ~ACCOUNT/"Library/Application Support/taskbox/app/.pkg-v${V}/Taskbox-v${V}.pkg" -target /`;
  expect(bridgeNotes(V)).toContain(remote);
  expect(bridgeNotes(V)).toContain("log in once (Screen Sharing works) so Taskbox opens again");
  expect(w.said.at(-1)).toContain(remote);
});

test("a draft whose app fails a check is never signed, for rc.5 or for Sparkle", async () => {
  const w = world({ publish: { failTool: "/usr/sbin/spctl" } });
  expect(await bridge(w.d, V)).toBe(1);
  expect(w.said.at(-1)).toContain("Gatekeeper refuses the app");
  expect(w.calls.some((c) => c[0] === "ssh-keygen" || c[0] === "sign_update")).toBe(false);
  expect(published(w.calls)).toBe(false);
});

test("signs nothing unless Enter is pressed, and nothing for a pkg the statement doesn't name, another commit, or a published release", async () => {
  for (const [o, why] of [
    [{ typed: "yes" }, "stopped: nothing was signed"],
    [{ pkg: new TextEncoder().encode("another pkg") }, `the draft's Workshop-v${V}.pkg isn't the one its statement names`],
    [{ tagAt: "e".repeat(40) }, `and v${V} is eeeeeee`],
    [{ draft: false }, "is published already"],
  ] as const) {
    const w = world(o);
    expect(await bridge(w.d, V)).toBe(1);
    expect(w.said.at(-1)).toContain(why);
    expect(w.calls.some((c) => c[0] === "ssh-keygen" || c[0] === "sign_update")).toBe(false);
    expect(published(w.calls)).toBe(false);
  }
});

test("a signature without Touch ID's presence flag is never uploaded", async () => {
  const w = world({ flags: 0x00 });
  expect(await bridge(w.d, V)).toBe(1);
  expect(w.said.at(-1)).toContain("isn't one rc.5 takes");
  expect(w.calls.some((c) => c[0] === "gh" && c[2] === "upload")).toBe(false);
  expect(published(w.calls)).toBe(false);
});
