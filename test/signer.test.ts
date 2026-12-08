// The release signer (signer/release.ts) against a fake GitHub, a fake build and a fake ssh-keygen sign that
// signs with an in-memory Secure Enclave-type key. What it publishes is checked by the box's own verify, with
// the real /usr/bin/ssh-keygen.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitTreeSha } from "../src/release/tree.ts";
import { NAMESPACE, pkgName, signerFingerprint, statementText, verifyRelease } from "../src/release.ts";
import { REVOKES, revokeListText } from "../src/release/revokes.ts";
import { pickIdentities, release, type Run } from "../signer/release.ts";
import { realKeygen, sha, statementFor } from "./release-fixture.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const REPO = "example-org/taskbox";
const COMMIT = "d".repeat(40);
const URL = "https://github.com/example-org/taskbox/actions/runs/7";
const PKG = pkgName("3.0.1");
const ENGINE = new TextEncoder().encode("the engine, unsigned");
const ok = (o: unknown = ""): Run => ({ code: 0, stdout: typeof o === "string" ? o : JSON.stringify(o), stderr: "" });
const no = (stderr: string): Run => ({ code: 1, stdout: "", stderr });

// pin: the signers line the release's tarball pins, the in-memory key's unless named.
function world(pin?: string) {
  const key = keyPair();
  const dir = mkdtempSync(join(tmpdir(), "taskbox-signer-"));
  mkdirSync(join(dir, "taskbox", "signers"), { recursive: true });
  writeFileSync(join(dir, "taskbox", "signers", "allowed_signers"), pin ?? key.line);
  writeFileSync(join(dir, "taskbox", "run.sh"), "#!/bin/sh\n");
  chmodSync(join(dir, "taskbox", "run.sh"), 0o755);
  const t = Bun.spawnSync(["/usr/bin/tar", "--format", "ustar", "-czf", join(dir, "t.tgz"), "-C", dir, "taskbox"], { env: { PATH: "/usr/bin:/bin" } });
  if (t.exitCode !== 0) throw new Error(t.stderr.toString());
  const tgz = new Uint8Array(readFileSync(join(dir, "t.tgz")));
  const revokes = new TextEncoder().encode(revokeListText([]));
  const s = statementFor("3.0.1", { sha256: sha(tgz), tree: gitTreeSha(join(dir, "taskbox")), commit: COMMIT, pr: 61, assets: { [REVOKES]: sha(revokes) } });
  // An unencrypted key file, as the Secure Enclave key's handle is.
  const len = Buffer.alloc(4);
  len.writeUInt32BE(4);
  const keyFile = join(dir, "id_ecdsa_sk_rk_taskbox-release");
  writeFileSync(keyFile, `-----BEGIN TEST-----\n${Buffer.concat([Buffer.from("openssh-key-v1\0"), len, Buffer.from("none")]).toString("base64")}\n-----END TEST-----\n`);

  const clone = { head: COMMIT, status: "" };
  const git = async (a: string[]): Promise<Run> => ok(a[0] === "rev-parse" ? `${clone.head}\n` : clone.status);
  const g = { tag: undefined as string | undefined, polls: 0, draft: undefined as Map<string, Uint8Array> | undefined, published: false, failEdits: 0, listFails: false, releases: [] as Record<string, unknown>[], older: new Map<string, { statement: string; revokes: string }>(), touches: 0, tags: 0, builds: 0, built: ENGINE, sign: (m: Uint8Array): string | Uint8Array => sshsig(key, m, { namespace: NAMESPACE }) };
  const said: string[] = [];
  const gh = async (a: string[]): Promise<Run> => {
    const path = a[0] === "api" ? a[1]! : "";
    if (path.endsWith("/git/ref/tags/v3.0.1")) return g.tag ? ok({ object: { type: "commit", sha: g.tag } }) : no("gh: Not Found (HTTP 404)");
    if (path.endsWith("/commits/main")) return ok({ sha: COMMIT });
    if (path.endsWith(`/commits/${COMMIT}/pulls`)) return ok([{ number: 61, merged_at: s.mergedAt, base: { ref: "main" }, merge_commit_sha: COMMIT, title: "Release 3.0.1" }]);
    if (path.endsWith("/git/refs")) return g.tags++, (g.tag = COMMIT), ok({});
    if (path.includes("/actions/workflows/release.yml/runs")) {
      // None yet, then waiting for approval, then done with a draft.
      const n = g.polls++;
      if (n === 2) g.draft = new Map([["statement.json", new TextEncoder().encode(statementText(s))], [s.tarball, tgz], [REVOKES, revokes]]);
      const run = { id: 7, head_branch: "v3.0.1", head_sha: COMMIT, path: ".github/workflows/release.yml", html_url: URL };
      return ok({ workflow_runs: n === 0 ? [] : [{ ...run, ...(n === 1 ? { status: "waiting" } : { status: "completed", conclusion: "success" }) }] });
    }
    if (path.includes("/releases?per_page=")) {
      expect(a.slice(2)).toEqual(["--paginate", "--slurp"]);
      return g.listFails ? no("gh: Bad Gateway (HTTP 502)") : ok([g.releases.slice(0, 1), g.releases.slice(1)]);
    }
    if (path.endsWith(`/git/commits/${COMMIT}`)) return ok({ tree: { sha: s.tree } });
    if (path.endsWith("/pulls/61")) return ok({ merged: true, base: { ref: "main" }, merge_commit_sha: COMMIT, title: "Release 3.0.1", user: { login: "pat" } });
    if (path.includes("/compare/main...")) return ok({ status: "identical" });
    if (a[0] === "release" && a[1] === "view") return g.draft ? ok({ isDraft: !g.published, url: "https://github.com/x", assets: [...g.draft.keys()].map((name) => ({ name })) }) : no("release not found");
    if (a[0] === "release" && a[1] === "download" && a[2] !== "v3.0.1") {
      const o = g.older.get(a[2]!);
      if (!o) return no(`unexpected gh ${a.join(" ")}`);
      writeFileSync(join(a[a.indexOf("--dir") + 1]!, "statement.json"), o.statement);
      writeFileSync(join(a[a.indexOf("--dir") + 1]!, REVOKES), o.revokes);
      return ok();
    }
    if (a[0] === "release" && a[1] === "download") {
      for (const [n, b] of g.draft!) writeFileSync(join(a[a.indexOf("--dir") + 1]!, n), b);
      return ok();
    }
    if (a[0] === "release" && a[1] === "upload") {
      for (const f of a.slice(5)) if (f.startsWith("/")) g.draft!.set(f.split("/").at(-1)!, new Uint8Array(readFileSync(f)));
      return ok();
    }
    if (a.slice(0, 3).join(" ") === "run download 7" && a.includes("engine")) {
      mkdirSync(a[a.indexOf("--dir") + 1]!, { recursive: true });
      writeFileSync(join(a[a.indexOf("--dir") + 1]!, "engine"), ENGINE);
      return ok();
    }
    if (a[0] === "release" && a[1] === "edit") return g.failEdits-- > 0 ? no("HTTP 502") : ((g.published = true), ok());
    return no(`unexpected gh ${a.join(" ")}`);
  };
  const keygen = async (a: string[]): Promise<Run> => {
    if (a[0] === "-l") return ok(`256 ${signerFingerprint(pin ?? key.line)} ssh: (ECDSA-SK)\n`);
    // The exact call taskbox sign made, so the signature is the kind boxes take.
    expect(a.slice(0, 5)).toEqual(["-Y", "sign", "-n", NAMESPACE, "-f"]);
    expect(a[5]).toBe(keyFile);
    g.touches++;
    writeFileSync(`${a[6]}.sig`, g.sign(new Uint8Array(readFileSync(a[6]!))));
    return ok();
  };
  // release/build.sh OUT --notarize: the engine, and the signed, notarized pkg.
  const build = async (out: string) => {
    g.builds++;
    writeFileSync(join(out, "engine"), g.built);
    writeFileSync(join(out, PKG), `notarized pkg ${g.builds}`);
    return 0;
  };
  const d = { repo: REPO, key: keyFile, work: dir, gh, keygen, git, build, verify: realKeygen, out: (l: string) => void said.push(l), sleep: async () => {} };
  return { d, g, said, s, tgz, clone, key };
}

test("tags, waits for approval, checks, builds, signs once, publishes: and a box takes what it published", async () => {
  const w = world();
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.said).toContain(`waiting  for your approval of the release run. Open ${URL} and approve "release".`);
  expect(w.said.at(-1)).toStartWith("done     published v3.0.1: ");
  expect(w.g.touches).toBe(1);
  const v = await verifyRelease(realKeygen, { statement: w.g.draft!.get("statement.json")!, signature: w.g.draft!.get("statement.json.sig")!, pinned: readFileSync(join(w.d.work, "taskbox", "signers", "allowed_signers"), "utf8"), workRoot: w.d.work, installed: { version: "3.0.0" }, tarball: w.tgz });
  expect(v.ok).toBe(true);
  // The statement is the draft's with the notarized pkg added, which is on the release.
  expect(w.said).toContain(`done     the engine built here is byte for byte the release run's (${sha(ENGINE)})`);
  expect(new TextDecoder().decode(w.g.draft!.get("statement.json")!)).toBe(statementText({ ...w.s, assets: { ...w.s.assets, [PKG]: sha(new TextEncoder().encode("notarized pkg 1")) } }));
  expect(new TextDecoder().decode(w.g.draft!.get(PKG)!)).toBe("notarized pkg 1");
}, 30_000);

test("run again after a failed publish: no second tag, no second touch", async () => {
  const w = world();
  w.g.failEdits = 1;
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toStartWith("failed   GitHub didn't publish the release: HTTP 502.");
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.said).toContain(`done     ${PKG} and the signed statement are already on the draft`);
  expect([w.g.tags, w.g.builds, w.g.touches, w.g.published]).toEqual([1, 1, 1, true]);
  // And once published, a third run changes nothing.
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.said.at(-1)).toStartWith("done     v3.0.1 is already published");
}, 30_000);

test("signs only from a clean clone at the release's commit", async () => {
  const w = world();
  w.clone.head = "e".repeat(40);
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toBe("failed   this clone is at eeeeeee, and the release is ddddddd. Run git switch main && git pull, then run this again.");
  expect(w.g.tags).toBe(0);
  w.clone.head = COMMIT;
  w.clone.status = "?? signer/extra.ts\n";
  w.g.tag = COMMIT;
  w.g.polls = 2;
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toStartWith("failed   this clone has changes in what the release is built from (signer, src, app, release,");
  expect(w.said.some((l) => l.includes("checked against GitHub"))).toBe(false);
  expect(w.g.touches).toBe(0);
}, 30_000);

test("an engine built here that isn't the release run's stops the release: nothing signed or uploaded", async () => {
  const w = world();
  w.g.built = new TextEncoder().encode("another engine");
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toStartWith("failed   the engine built here isn't byte for byte the one the release run built from v3.0.1");
  expect([w.g.touches, w.g.draft!.has(PKG), w.g.draft!.has("statement.json.sig"), w.g.published]).toEqual([0, false, false, false]);
}, 30_000);

test("signs with one team's Developer ID identities, one of each kind", () => {
  const line = (n: number, sha1: string, name: string) => `  ${n}) ${sha1} "${name}"`;
  const app = line(1, "A".repeat(40), "Developer ID Application: Pat Example (TEAM123456)");
  const inst = line(2, "B".repeat(40), "Developer ID Installer: Pat Example (TEAM123456)");
  expect(pickIdentities([app, inst, "     2 valid identities found"].join("\n"), "", "TEAM123456")).toEqual({ app: "A".repeat(40), installer: "B".repeat(40) });
  expect(pickIdentities(app, "", "TEAM123456")).toStartWith(`the keychain has no "Developer ID Installer" identity`);
  expect(pickIdentities([app, inst, line(3, "C".repeat(40), "Developer ID Installer: Other (TEAM999999)")].join("\n"), "", "TEAM123456")).toStartWith("the keychain holds Developer ID identities of more than one team (TEAM123456, TEAM999999)");
});

test("signs only with the Developer ID team the app pins", () => {
  const line = (n: number, sha1: string, name: string) => `  ${n}) ${sha1} "${name}"`;
  const ids = [line(1, "A".repeat(40), "Developer ID Application: Pat Example (TEAM123456)"), line(2, "B".repeat(40), "Developer ID Installer: Pat Example (TEAM123456)")].join("\n");
  expect(pickIdentities(ids, "", "TEAM999999")).toStartWith("the keychain's Developer ID identities are team TEAM123456, and taskbox pins team TEAM999999");
  expect(pickIdentities(ids, "", "")).toStartWith("taskbox pins no Developer ID team");
});

test("a draft without the revoke list its statement names stops the release: nothing signed", async () => {
  const w = world();
  const gh = w.d.gh;
  w.d.gh = async (a) => {
    const r = await gh(a);
    w.g.draft?.delete(REVOKES);
    return r;
  };
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toBe(`failed   the draft has no ${REVOKES}, which its statement names, and the updater refuses a release without it. Delete the draft and re-run the release run.`);
  expect([w.g.touches, w.g.published]).toEqual([0, false]);
}, 30_000);

// A previous release that holds a revoke the draft lacks, as GitHub lists it: pre-releases only, out of order.
function olderRelease(w: ReturnType<typeof world>, version: string, revoked: string[]) {
  const revokes = revokeListText(revoked);
  const st = statementText(statementFor(version, { assets: { [REVOKES]: sha(new TextEncoder().encode(revokes)) } }));
  w.g.older.set(`v${version}`, { statement: st, revokes });
  return { tag_name: `v${version}`, draft: false, prerelease: true, assets: [{ name: REVOKES }] };
}

test("the previous release is the highest version below this one, pre-releases included, by version not date", async () => {
  const w = world();
  const rc10 = olderRelease(w, "3.0.1-rc.10", ["a".repeat(64)]);
  const rc9 = olderRelease(w, "3.0.1-rc.9", []);
  // rc.10 sorts after rc.9; a draft of the same version and a later version are no candidates.
  w.g.releases = [rc9, { tag_name: "v3.0.1", draft: true, assets: [] }, { tag_name: "v3.0.2-rc.1", draft: false, assets: [] }, rc10];
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toBe("failed   the draft's revoke list drops a revoke v3.0.1-rc.10 holds. Delete the draft and re-run the release run.");
  expect([w.g.touches, w.g.published]).toEqual([0, false]);
}, 30_000);

test("with no earlier release the check has nothing to compare and goes on", async () => {
  const w = world();
  w.g.releases = [{ tag_name: "v3.0.2-rc.1", draft: false, assets: [] }];
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.g.published).toBe(true);
}, 30_000);

test("a release list GitHub doesn't give stops the release: the revoke check is never skipped", async () => {
  const w = world();
  w.g.listFails = true;
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toStartWith("failed   GitHub didn't list the releases: gh: Bad Gateway (HTTP 502).");
  expect([w.g.touches, w.g.published]).toEqual([0, false]);
}, 30_000);

// ssh-keygen -Y sign can exit 0 with a signature that doesn't verify: a Touch ID prompt dismissed or timed out.
// The signer's last check is the box's own (verifySigned, the real ssh-keygen); it says what the signature shows,
// uploads nothing and keeps the statement and signature for a look.
async function badSignature(w: ReturnType<typeof world>): Promise<string> {
  expect(await release(w.d, "3.0.1")).toBe(1);
  const last = w.said.at(-1)!;
  expect([w.g.touches, w.g.draft!.has(PKG), w.g.draft!.has("statement.json.sig"), w.g.published]).toEqual([1, false, false, false]);
  expect(last).not.toContain("Report this as a bug");
  const kept = /kept in (\S+?)[;.]( |$)/.exec(last)?.[1];
  expect(kept && existsSync(join(kept, "statement.json")) && existsSync(join(kept, "statement.json.sig"))).toBe(true);
  rmSync(kept!, { recursive: true, force: true });
  return last;
}

test("a signature without the presence flag: Touch ID wasn't confirmed, run it again", async () => {
  const w = world();
  w.g.sign = (m) => sshsig(w.key, m, { namespace: NAMESPACE, flags: 0 });
  expect(await badSignature(w)).toMatch(/^failed   Touch ID wasn't confirmed: the new signature by SHA256:\S+ doesn't show you were present \(flags 0x00\)\. Run this again and confirm Touch ID when it asks\. Nothing was uploaded\./);
}, 30_000);

test("a signature by the pinned key that doesn't verify over the statement: most likely Touch ID, with ssh-keygen's words", async () => {
  const w = world();
  w.g.sign = (m) => sshsig(w.key, new Uint8Array([...m, 0x20]), { namespace: NAMESPACE });
  const last = await badSignature(w);
  expect(last).toStartWith("failed   Touch ID most likely wasn't confirmed: the new signature names the pinned key SHA256:");
  expect(last).toContain("; ssh-keygen said: ");
}, 30_000);

test("a signature by another key: says which, and that the release pins another", async () => {
  const w = world();
  const other = keyPair();
  w.g.sign = (m) => sshsig(other, m, { namespace: NAMESPACE });
  expect(await badSignature(w)).toStartWith(`failed   the new signature is by ${signerFingerprint(other.line)}, and the release pins ${signerFingerprint(w.key.line)}, so the Secure Enclave answered with another key.`);
}, 30_000);

test("a file that isn't a signature: Touch ID wasn't confirmed", async () => {
  const w = world();
  w.g.sign = () => new Uint8Array();
  expect(await badSignature(w)).toStartWith("failed   Touch ID wasn't confirmed: ssh-keygen wrote no signature taskbox reads.");
}, 30_000);

// The real Secure Enclave signature (fixtures/se-signature) is by the release key signers/allowed_signers pins,
// over message.txt. Pinned as a release pins it, it signs no statement, and the signer says so.
test("a real Secure Enclave signature by the pinned key, over other bytes, fails the signer's last check", async () => {
  const fx = (n: string) => readFileSync(join(import.meta.dir, "fixtures/se-signature", n), "utf8");
  const pin = `taskbox-release namespaces="taskbox-release" ${fx("key.pub").trim()}\n`;
  const w = world(pin);
  w.g.sign = () => fx("message.txt.sig");
  expect(await badSignature(w)).toStartWith(`failed   Touch ID most likely wasn't confirmed: the new signature names the pinned key ${signerFingerprint(pin)} (flags 0x`);
}, 30_000);
