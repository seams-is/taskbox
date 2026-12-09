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
  const g = { tag: undefined as string | undefined, polls: 0, draft: undefined as Map<string, Uint8Array> | undefined, published: false, failEdits: 0, listFails: false, releases: [] as Record<string, unknown>[], older: new Map<string, { statement: string; revokes: string }>(), touches: 0, tags: 0, builds: 0, built: ENGINE, events: [] as string[], answer: "3.0.1" as string | undefined, compare: undefined as unknown, pulls: {} as Record<string, unknown[]>, sign: (m: Uint8Array): string | Uint8Array => sshsig(key, m, { namespace: NAMESPACE }) };
  const said: string[] = [];
  const gh = async (a: string[]): Promise<Run> => {
    const path = a[0] === "api" ? a[1]! : "";
    if (path.endsWith("/git/ref/tags/v3.0.1")) return g.tag ? ok({ object: { type: "commit", sha: g.tag } }) : no("gh: Not Found (HTTP 404)");
    if (path.endsWith("/commits/main")) return ok({ sha: COMMIT });
    if (path.endsWith(`/commits/${COMMIT}/pulls`)) return ok([{ number: 61, merged_at: s.mergedAt, base: { ref: "main" }, merge_commit_sha: COMMIT, title: "Release 3.0.1", user: { login: "pat" } }]);
    if (/\/commits\/[0-9a-f]{40}\/pulls$/.test(path)) return ok(g.pulls[path.split("/").at(-2)!] ?? []);
    if (path.includes("/compare/v")) {
      expect(a.slice(2)).toEqual(["--paginate", "--slurp"]);
      return ok(g.compare ?? [{ total_commits: 1, commits: [{ sha: COMMIT, parents: [{ sha: "0".repeat(40) }] }], files: [] }]);
    }
    if (path.endsWith("/git/refs")) return g.events.push("tag"), g.tags++, (g.tag = COMMIT), ok({});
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
    g.events.push("sign");
    g.touches++;
    writeFileSync(`${a[6]}.sig`, g.sign(new Uint8Array(readFileSync(a[6]!))));
    return ok();
  };
  // release/build.sh OUT --notarize: the engine, and the signed, notarized pkg.
  const build = async (out: string) => {
    g.builds++;
    g.events.push("build");
    writeFileSync(join(out, "engine"), g.built);
    writeFileSync(join(out, PKG), `notarized pkg ${g.builds}`);
    return 0;
  };
  const d = { repo: REPO, key: keyFile, work: dir, gh, keygen, git, build, verify: realKeygen, out: (l: string) => void said.push(l), ask: async (q: string) => (g.events.push("ask"), said.push(q), g.answer), sleep: async () => {} };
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
  expect(w.said.at(-1)).toBe("failed   this clone is at eeeeeee, and the release is ddddddd. The signer runs only from the commit it releases, so nothing was tagged, built or signed. If the release above is what you want, bring this clone to exactly that commit (git fetch origin, then git merge --ff-only ddddddd), then run this again.");
  // What the release holds is shown first, by the code the clone has now; nothing is asked, tagged or pulled.
  expect(w.said).toContain(`         Commit   ${COMMIT}`);
  expect(w.said.some((l) => /git pull/.test(l))).toBe(false);
  expect(w.g.events).toEqual([]);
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

// What the owner sees before saying yes: the PRs since the previous release, and what to read closely.
function since(w: ReturnType<typeof world>, files: string[]) {
  const c = (sha: string, parent: string, message: string, login?: string) => ({ sha, parents: [{ sha: parent }], commit: { message, author: { name: "Sam Example" } }, author: login ? { login } : null });
  const [a, b, x] = ["a".repeat(40), "b".repeat(40), "f".repeat(40)];
  w.g.releases = [{ tag_name: "v3.0.0", draft: false, assets: [] }];
  w.g.pulls[a] = [{ number: 60, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, merge_commit_sha: a, title: "Faster \u001b[31mpairing", user: { login: "sam" } }];
  // Oldest first, as GitHub lists them; b is pushed straight to main; x is a commit inside PR 60.
  w.g.compare = [{ total_commits: 4, commits: [c(x, "0".repeat(40), "wip"), c(a, "0".repeat(40), "Merge pull request #60"), c(b, a, "quick fix", "sam"), c(COMMIT, b, "Merge pull request #61")], files: files.map((filename) => ({ filename, status: "modified" })) }];
}

test("shows the release and asks for the version before it tags, builds or signs anything", async () => {
  const w = world();
  since(w, ["src/shell/view.ts"]);
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.g.events).toEqual(["ask", "tag", "build", "sign"]);
  const shown = w.said.slice(0, w.said.findIndex((l) => l.startsWith("Type 3.0.1")) + 1);
  expect(shown).toEqual([
    "",
    "         v3.0.1 of example-org/taskbox, not tagged yet",
    `         Commit   ${COMMIT}`,
    "         Since    v3.0.0: 2 PRs, 4 commits, 1 file",
    "           #61  Release 3.0.1, by pat",
    "           bbbbbbb  quick fix, by sam, not from a PR",
    "           #60  Faster  [31mpairing, by sam",
    "         All changes: https://github.com/example-org/taskbox/compare/v3.0.0...ddddddd",
    "         Read these closely:",
    "           bbbbbbb was pushed straight to main, not merged from a PR",
    "",
    "Type 3.0.1 and press Return to tag, build, sign and publish it. Anything else stops: ",
  ]);
}, 30_000);

test("files that decide how taskbox is built, signed or trusted are called out", async () => {
  const w = world();
  const files = ["signers/allowed_signers", "signer/release.ts", ".github/workflows/release.yml", "release/build.sh", "versions.json", "src/shell/setup/postinstall", "src/shell/update/updater.ts", "src/release.ts", "bun.lock", "src/shell/view.ts", "docs/release.md"];
  since(w, files);
  w.g.answer = "no";
  expect(await release(w.d, "3.0.1")).toBe(1);
  const closer = w.said.slice(w.said.indexOf("         Read these closely:") + 1).filter((l) => l.startsWith("           ")).map((l) => l.trim().split(/\s{2,}/));
  expect(closer).toEqual([
    ["bbbbbbb was pushed straight to main, not merged from a PR"],
    ["signers/allowed_signers", "the release keys every Mac trusts"],
    ["signer/release.ts", "this signer, the code that is running now"],
    [".github/workflows/release.yml", "GitHub workflows, which make the release"],
    ["release/build.sh", "the build, which runs with your Developer ID"],
    ["versions.json", "the pinned tools and their hashes"],
    ["src/shell/setup/postinstall", "runs as root when taskbox installs"],
    ["src/shell/update/updater.ts", "how Macs check and take updates"],
    ["src/release.ts", "how Macs check and take updates"],
    ["bun.lock", "the build's dependencies"],
  ]);
}, 30_000);

test("with nothing to read closely it says so", async () => {
  const w = world();
  since(w, ["src/shell/view.ts"]);
  w.g.pulls["b".repeat(40)] = [{ number: 59, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, merge_commit_sha: "b".repeat(40), title: "Copy", user: { login: "pat" } }];
  w.g.answer = "";
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said).toContain("         Nothing changes the signer, the build, the release keys, the workflows, install scripts, the updater or pinned tools.");
}, 30_000);

test("anything but the version stops cleanly: nothing tagged, built or signed", async () => {
  for (const [answer, last] of [
    ["yes", `stopped  nothing was tagged, built or signed: you typed "yes", not 3.0.1. Run this again when you want to release v3.0.1.`],
    ["", "stopped  nothing was tagged, built or signed. Run this again when you want to release v3.0.1."],
    [undefined, "failed   the signer asks you to type the version before it builds or signs, and there's no terminal here to ask in. Nothing was tagged, built or signed. Run it in the Terminal app: bun signer/release.ts 3.0.1"],
  ] as const) {
    const w = world();
    w.g.answer = answer;
    expect(await release(w.d, "3.0.1")).toBe(1);
    expect(w.said.at(-1)).toBe(last);
    expect([w.g.events, w.g.tags, w.g.builds, w.g.touches, w.g.published]).toEqual([["ask"], 0, 0, 0, false]);
  }
  // v3.0.1 is the same version.
  const w = world();
  w.g.answer = " v3.0.1\n";
  expect(await release(w.d, "3.0.1")).toBe(0);
}, 30_000);

test("a run again with the draft there asks again before it builds or signs", async () => {
  const w = world();
  w.g.answer = "3.0.0";
  w.g.tag = COMMIT;
  w.g.polls = 2;
  await w.d.gh(["api", "repos/example-org/taskbox/actions/workflows/release.yml/runs"]);
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said).toContain("         v3.0.1 of example-org/taskbox");
  expect(w.said).toContain("Type 3.0.1 and press Return to build, sign and publish it. Anything else stops: ");
  expect([w.g.events, w.g.builds, w.g.touches]).toEqual([["ask"], 0, 0]);
  w.g.answer = "3.0.1";
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.g.events).toEqual(["ask", "ask", "build", "sign"]);
}, 30_000);
