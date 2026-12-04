// The release signer (signer/release.ts) against a fake GitHub and a fake ssh-keygen sign that signs
// with an in-memory Secure Enclave-type key. What it publishes is checked by the box's own verify, with
// the real /usr/bin/ssh-keygen.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitTreeSha } from "../src/release/tree.ts";
import { NAMESPACE, signerFingerprint, statementText, verifyRelease } from "../src/release.ts";
import { REVOKES, revokeListText } from "../src/release/revokes.ts";
import { release, type Run } from "../signer/release.ts";
import { ASSET, realKeygen, sha, statementFor } from "./release-fixture.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const REPO = "example-org/taskbox";
const COMMIT = "d".repeat(40);
const URL = "https://github.com/example-org/taskbox/actions/runs/7";
const ok = (o: unknown = ""): Run => ({ code: 0, stdout: typeof o === "string" ? o : JSON.stringify(o), stderr: "" });
const no = (stderr: string): Run => ({ code: 1, stdout: "", stderr });

function world() {
  const key = keyPair();
  const dir = mkdtempSync(join(tmpdir(), "taskbox-signer-"));
  mkdirSync(join(dir, "taskbox", "signers"), { recursive: true });
  writeFileSync(join(dir, "taskbox", "signers", "allowed_signers"), key.line);
  writeFileSync(join(dir, "taskbox", "run.sh"), "#!/bin/sh\n");
  chmodSync(join(dir, "taskbox", "run.sh"), 0o755);
  const t = Bun.spawnSync(["/usr/bin/tar", "--format", "ustar", "-czf", join(dir, "t.tgz"), "-C", dir, "taskbox"], { env: { PATH: "/usr/bin:/bin" } });
  if (t.exitCode !== 0) throw new Error(t.stderr.toString());
  const tgz = new Uint8Array(readFileSync(join(dir, "t.tgz")));
  const revokes = new TextEncoder().encode(revokeListText([]));
  const s = statementFor("3.0.1", { sha256: sha(tgz), tree: gitTreeSha(join(dir, "taskbox")), commit: COMMIT, pr: 61, assets: { "tailscale-1.104.5.tar.gz": sha(ASSET), [REVOKES]: sha(revokes) } });
  // An unencrypted key file, as the Secure Enclave key's handle is.
  const len = Buffer.alloc(4);
  len.writeUInt32BE(4);
  const keyFile = join(dir, "id_ecdsa_sk_rk_taskbox-release");
  writeFileSync(keyFile, `-----BEGIN TEST-----\n${Buffer.concat([Buffer.from("openssh-key-v1\0"), len, Buffer.from("none")]).toString("base64")}\n-----END TEST-----\n`);

  const clone = { head: COMMIT, status: "" };
  const git = async (a: string[]): Promise<Run> => ok(a[0] === "rev-parse" ? `${clone.head}\n` : clone.status);
  const g = { tag: undefined as string | undefined, polls: 0, draft: undefined as Map<string, Uint8Array> | undefined, published: false, failEdits: 0, touches: 0, tags: 0 };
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
      if (n === 2) g.draft = new Map([["statement.json", new TextEncoder().encode(statementText(s))], [s.tarball, tgz], ["tailscale-1.104.5.tar.gz", ASSET], [REVOKES, revokes]]);
      const run = { head_branch: "v3.0.1", head_sha: COMMIT, path: ".github/workflows/release.yml", html_url: URL };
      return ok({ workflow_runs: n === 0 ? [] : [{ ...run, ...(n === 1 ? { status: "waiting" } : { status: "completed", conclusion: "success" }) }] });
    }
    if (path.endsWith("/releases/latest")) return no("gh: Not Found (HTTP 404)");
    if (path.endsWith(`/git/commits/${COMMIT}`)) return ok({ tree: { sha: s.tree } });
    if (path.endsWith("/pulls/61")) return ok({ merged: true, base: { ref: "main" }, merge_commit_sha: COMMIT, title: "Release 3.0.1", user: { login: "pat" } });
    if (path.includes("/compare/main...")) return ok({ status: "identical" });
    if (a[0] === "release" && a[1] === "view") return g.draft ? ok({ isDraft: !g.published, url: "https://github.com/x", assets: [...g.draft.keys()].map((name) => ({ name })) }) : no("release not found");
    if (a[0] === "release" && a[1] === "download") {
      for (const [n, b] of g.draft!) writeFileSync(join(a[a.indexOf("--dir") + 1]!, n), b);
      return ok();
    }
    if (a[0] === "release" && a[1] === "upload") {
      for (const f of a.slice(5)) if (f.startsWith("/")) g.draft!.set(f.split("/").at(-1)!, new Uint8Array(readFileSync(f)));
      return ok();
    }
    if (a[0] === "release" && a[1] === "edit") return g.failEdits-- > 0 ? no("HTTP 502") : ((g.published = true), ok());
    return no(`unexpected gh ${a.join(" ")}`);
  };
  const keygen = async (a: string[]): Promise<Run> => {
    if (a[0] === "-l") return ok(`256 ${signerFingerprint(key.line)} ssh: (ECDSA-SK)\n`);
    // The exact call taskbox sign made, so the signature is the kind boxes take.
    expect(a.slice(0, 5)).toEqual(["-Y", "sign", "-n", NAMESPACE, "-f"]);
    expect(a[5]).toBe(keyFile);
    g.touches++;
    writeFileSync(`${a[6]}.sig`, sshsig(key, new Uint8Array(readFileSync(a[6]!)), { namespace: NAMESPACE }));
    return ok();
  };
  const d = { repo: REPO, key: keyFile, work: dir, gh, keygen, git, verify: realKeygen, out: (l: string) => void said.push(l), sleep: async () => {} };
  return { d, g, said, s, tgz, clone };
}

test("tags, waits for approval, checks, signs once, publishes: and a box takes what it published", async () => {
  const w = world();
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.said).toContain(`waiting  for your approval of the release run. Open ${URL} and approve "release".`);
  expect(w.said.at(-1)).toStartWith("done     published v3.0.1: ");
  expect(w.g.touches).toBe(1);
  const v = await verifyRelease(realKeygen, { statement: w.g.draft!.get("statement.json")!, signature: w.g.draft!.get("statement.json.sig")!, pinned: readFileSync(join(w.d.work, "taskbox", "signers", "allowed_signers"), "utf8"), workRoot: w.d.work, installed: { version: "3.0.0" }, tarball: w.tgz });
  expect(v.ok).toBe(true);
  // The statement is the draft's, byte for byte.
  expect(new TextDecoder().decode(w.g.draft!.get("statement.json")!)).toBe(statementText(w.s));
}, 30_000);

test("run again after a failed publish: no second tag, no second touch", async () => {
  const w = world();
  w.g.failEdits = 1;
  expect(await release(w.d, "3.0.1")).toBe(1);
  expect(w.said.at(-1)).toStartWith("failed   GitHub didn't publish the release: HTTP 502.");
  expect(await release(w.d, "3.0.1")).toBe(0);
  expect(w.said).toContain("done     statement.json is already signed on the draft");
  expect([w.g.tags, w.g.touches, w.g.published]).toEqual([1, 1, true]);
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
  expect(w.said.at(-1)).toStartWith("failed   this clone has changes under signer/ or src/");
  expect(w.said.some((l) => l.includes("checked against GitHub"))).toBe(false);
  expect(w.g.touches).toBe(0);
}, 30_000);
