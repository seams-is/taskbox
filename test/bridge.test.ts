// The rc.6 bridge (release/bridge.ts) against a fake GitHub and a fake ssh-keygen sign: it signs only the draft's
// own statement, once the owner types the version, and publishes only a signature rc.5 takes (the real
// ssh-keygen verify, with the presence flag).
import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge, type Deps, type Run } from "../release/bridge.ts";
import { NAMESPACE, statementText } from "../src/release.ts";
import { realKeygen, sha, statementFor } from "./release-fixture.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const V = "4.0.0-rc.6";
const PKG = new TextEncoder().encode("the pkg");
const REVOKES = new TextEncoder().encode('{"v":1,"transitions":[]}\n');

function world(o: { flags?: number; typed?: string; pkg?: Uint8Array; tagAt?: string; draft?: boolean } = {}) {
  const key = keyPair();
  const draft = mkdtempSync(join(tmpdir(), "taskbox-bridge-draft-"));
  const work = mkdtempSync(join(tmpdir(), "taskbox-bridge-work-"));
  const s = statementFor(V, { assets: { [`Taskbox-v${V}.pkg`]: sha(PKG), "signers-revokes.json": sha(REVOKES) } });
  writeFileSync(join(draft, "statement.json"), statementText(s));
  writeFileSync(join(draft, `Taskbox-v${V}.pkg`), o.pkg ?? PKG);
  writeFileSync(join(draft, "signers-revokes.json"), REVOKES);
  const calls: string[][] = [];
  const said: string[] = [];
  const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
  const d: Deps = {
    gh: async (a) => {
      calls.push(a);
      if (a[0] === "release" && a[1] === "view") return ok(JSON.stringify({ isDraft: o.draft ?? true, assets: ["statement.json", "signers-revokes.json", `Taskbox-v${V}.pkg`].map((name) => ({ name })) }));
      if (a[0] === "release" && a[1] === "download") {
        for (const n of ["statement.json", "signers-revokes.json", `Taskbox-v${V}.pkg`]) copyFileSync(join(draft, n), join(a[4]!, n));
        return ok();
      }
      if (a[0] === "api") return ok(`${o.tagAt ?? s.commit}\n`);
      return ok();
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
    work,
    out: (l) => said.push(l),
    ask: async () => o.typed ?? V,
  };
  return { d, calls, said };
}

const published = (calls: string[][]) => calls.some((c) => c[1] === "edit");

test("signs the draft's statement, checks it as rc.5 will, uploads it and publishes the draft as a pre-release", async () => {
  const w = world();
  expect(await bridge(w.d, V)).toBe(0);
  expect(w.said.some((l) => l.includes(V))).toBe(true);
  expect(w.calls.find((c) => c[0] === "ssh-keygen")).toEqual(["ssh-keygen", "-Y", "sign", "-n", "taskbox-release", "-f", "/k", join(w.d.work, "statement.json")]);
  expect(w.calls.find((c) => c[1] === "upload")).toEqual(["release", "upload", `v${V}`, join(w.d.work, "statement.json.sig")]);
  expect(w.calls.at(-1)).toEqual(["release", "edit", `v${V}`, "--draft=false", "--prerelease=true"]);
});

test("signs nothing unless the version is typed, and nothing for a pkg the statement doesn't name, another commit, or a published release", async () => {
  for (const [o, why] of [
    [{ typed: "yes" }, "stopped: nothing was signed"],
    [{ pkg: new TextEncoder().encode("another pkg") }, `the draft's Taskbox-v${V}.pkg isn't the one its statement names`],
    [{ tagAt: "e".repeat(40) }, `and v${V} is eeeeeee`],
    [{ draft: false }, "is published already"],
  ] as const) {
    const w = world(o);
    expect(await bridge(w.d, V)).toBe(1);
    expect(w.said.at(-1)).toContain(why);
    expect(w.calls.some((c) => c[0] === "ssh-keygen")).toBe(false);
    expect(published(w.calls)).toBe(false);
  }
});

test("a signature without Touch ID's presence flag is never uploaded", async () => {
  const w = world({ flags: 0x00 });
  expect(await bridge(w.d, V)).toBe(1);
  expect(w.said.at(-1)).toContain("isn't one rc.5 takes");
  expect(w.calls.some((c) => c[1] === "upload")).toBe(false);
  expect(published(w.calls)).toBe(false);
});
