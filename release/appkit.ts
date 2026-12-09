// An app release as the updater takes it, built with Apple's tools, for the VM self-test and the tests:
// Taskbox.app (the engine at Contents/Helpers/taskbox, signed ad hoc, as a build that never saw a Developer ID,
// and the release keys it pins in Contents/Resources/signers, as app/build.sh puts them), its pkg (pkgbuild, with
// taskbox's postinstall), and the release folder: statement.json naming the pkg and the revoke list, signed by a
// key made for the run, beside them. The real release's app and pkg are signed by the signer.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelOf, NAMESPACE, type Statement, statementText } from "../src/release.ts";
import { REVOKES, revokeListText } from "../src/release/revokes.ts";
import { ROOT_KEY, TRANSITION, TRANSITION_SIG } from "../src/release/signers.ts";
import { pkgName, SIGNERS } from "../src/shell/update/release.ts";
import { keyPair, sshsig } from "../test/sshsig.ts";

const REPO = join(import.meta.dir, "..");
const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
};

// The release keys an app pins, and a change of them with its signature.
export interface Pin {
  signers: string;
  root?: string; // signers/root_key
  transition?: string;
  sig?: string;
}

// The app's bundle in root/Applications/Taskbox.app, around an engine binary.
export function buildApp(root: string, engine: string, version: string, pin?: Pin): string {
  const app = join(root, "Applications", "Taskbox.app");
  mkdirSync(join(app, "Contents", "Helpers"), { recursive: true });
  if (pin) {
    const at = join(app, "Contents", "Resources");
    mkdirSync(join(at, "signers"), { recursive: true });
    writeFileSync(join(at, SIGNERS), pin.signers);
    if (pin.root !== undefined) writeFileSync(join(at, ROOT_KEY), pin.root);
    if (pin.transition !== undefined) writeFileSync(join(at, TRANSITION), pin.transition);
    if (pin.sig) writeFileSync(join(at, TRANSITION_SIG), pin.sig);
  }
  copyFileSync(engine, join(app, "Contents", "Helpers", "taskbox"));
  chmodSync(join(app, "Contents", "Helpers", "taskbox"), 0o755);
  const plist = join(app, "Contents", "Info.plist");
  run("/usr/bin/plutil", ["-create", "xml1", plist]);
  for (const [k, v] of [["CFBundleIdentifier", "is.seams.taskbox"], ["CFBundleName", "Taskbox"], ["CFBundlePackageType", "APPL"], ["CFBundleShortVersionString", version], ["CFBundleVersion", version]]) run("/usr/bin/plutil", ["-insert", k!, "-string", v!, plist]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", join(app, "Contents", "Helpers", "taskbox")]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", app]);
  return app;
}

// The pkg as release/pkg.sh lays it out (a component inside a product archive, with the preinstall and the
// postinstall), less Softnet: the app, the CLI link, and the scripts.
export function buildPkg(root: string, version: string, out: string): string {
  mkdirSync(join(root, "usr", "local", "bin"), { recursive: true });
  spawnSync("/bin/ln", ["-sf", "/Applications/Taskbox.app/Contents/Helpers/taskbox", join(root, "usr", "local", "bin", "taskbox")]);
  const work = mkdtempSync(join(tmpdir(), "taskbox-pkg-"));
  const scripts = join(work, "scripts");
  mkdirSync(scripts);
  for (const s of ["preinstall", "postinstall"]) {
    copyFileSync(join(REPO, "src/shell/setup", s), join(scripts, s));
    chmodSync(join(scripts, s), 0o755);
  }
  mkdirSync(out, { recursive: true });
  const pkg = join(out, pkgName(version));
  run("/usr/bin/pkgbuild", ["--root", root, "--scripts", scripts, "--identifier", "is.seams.taskbox", "--version", version, "--install-location", "/", "--ownership", "recommended", join(work, "taskbox.pkg")]);
  run("/usr/bin/productbuild", ["--package", join(work, "taskbox.pkg"), pkg]);
  rmSync(work, { recursive: true, force: true });
  return pkg;
}

export type Key = ReturnType<typeof keyPair>;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// statement.json naming the pkg and the revoke list, and its signature by key, beside the pkg in its folder.
export function signRelease(key: Key, version: string, pkg: string, over: Partial<Statement> = {}, revokes: string[] = []): void {
  const dir = join(pkg, "..");
  const list = new TextEncoder().encode(revokeListText(revokes));
  writeFileSync(join(dir, REVOKES), list);
  const s: Statement = {
    v: 1, name: "taskbox", version, channel: channelOf(version), tag: `v${version}`, tarball: `taskbox-v${version}.tar.gz`,
    sha256: "0".repeat(64), tree: "0".repeat(40), assets: { [pkgName(version)]: sha(new Uint8Array(readFileSync(pkg))), [REVOKES]: sha(list) }, minFrom: "2.6.1",
    settingsSchema: [4, 4], answers: [3, 4], pr: 1, mergedAt: "2026-12-04T00:00:00Z", commit: "0".repeat(40), notes: "app release built for a test", ...over,
  };
  const text = statementText(s);
  writeFileSync(join(dir, "statement.json"), text);
  writeFileSync(join(dir, "statement.json.sig"), sshsig(key, new TextEncoder().encode(text), { namespace: NAMESPACE, flags: 0x05 }));
}

// One whole release folder for version, around an engine binary. Its app pins key unless pin says otherwise.
export function appRelease(key: Key, engine: string, version: string, out: string, o: { pin?: Pin; revokes?: string[] } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "taskbox-pkg-root-"));
  try {
    buildApp(root, engine, version, o.pin ?? { signers: key.line });
    const pkg = buildPkg(root, version, out);
    signRelease(key, version, pkg, {}, o.revokes);
    return out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
