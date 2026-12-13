// The rename from taskbox to Workshop. The old name stays only where the allowlist says why; each TEMPORARY entry
// goes in the release after the rename, when this allowlist holds only history. And the one release's bridges:
// the engine's settings carried from the old folder, workshop tidy's leftovers, the old job markers.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { carryOldSettings, fromOldMark, leftovers, oldIdentities, SC_AUTH, SECURITY, TCCUTIL } from "../src/shell/old-name.ts";
import { type Io, main } from "../src/shell/main.ts";
import type { Runner } from "../src/shell/run.ts";
import { runnerGroup } from "../src/shell/setup/github-app.ts";
import { tmp } from "./tmpclean.ts";

const REPO = join(import.meta.dir, "..");

// Every tracked file that still says the old name, and why.
const ALLOWED: Record<string, string> = {
  // TEMPORARY, the rename's one release: delete in the release after.
  "src/shell/old-name.ts": "the rename's bridges",
  "app/Sources/OldName.swift": "the app's carry and old person key delete",
  "app/Workshop.entitlements": "the old keychain group",
  "app/build.sh": "the old keychain group's profile check",
  "src/shell/work/progress.ts": "the old job markers",
  "src/copy/shell.ts": "old-name.* words",
  "src/copy/cli.ts": "workshop tidy's words",
  "src/copy/root.ts": "the preinstall's move from taskbox v4 (and v3, below)",
  "src/shell/setup/preinstall": "the move from taskbox v4 (and v3, below)",
  "test/preinstall.test.ts": "its test",
  "test/old-name.test.ts": "this test",
  // The move from taskbox v3: deleted with the v3 cleanup (the rename runbook's A2).
  "release/pkg.sh": "v3",
  "release/selftest-guest.sh": "v3",
  "app/Sources/Feed.swift": "v3",
  "app/Sources/Uninstall.swift": "v3",
  "src/copy/app.ts": "v3",
  "README.md": "v3",
  "test/uninstall.test.ts": "v3",
  "test/copy.test.ts": "v3",
  // The rc.5 bridge and its release key (namespace taskbox-release): deleted with it (the runbook's A1).
  "release/bridge.ts": "rc.5 bridge",
  "test/bridge.test.ts": "rc.5 bridge",
  "signers/allowed_signers": "rc.5 bridge",
  "test/fixtures/release-key-trial.signers": "rc.5 bridge",
  "test/fixtures/README.md": "rc.5 bridge",
  "src/release.ts": "rc.5 bridge",
  "test/release.test.ts": "rc.5 bridge",
  "test/release-tags.test.ts": "rc.5 bridge",
  "test/shell-sshsig.test.ts": "rc.5 bridge",
  "test/sshsig.ts": "rc.5 bridge",
  "release/setup.ts": "rc.5 bridge",
  "docs/secrets.md": "rc.5 bridge",
  // History: recorded as they were.
  "test/fixtures/github/worker-2.338.2-steps.log": "a recorded GitHub log",
  "test/fixtures/github/worker-2.338.2-cancelled.log": "a recorded GitHub log",
};

describe("the old name", () => {
  test("is only where the allowlist says why", () => {
    const r = Bun.spawnSync(["/usr/bin/git", "grep", "-l", "-i", "taskbox"], { cwd: REPO });
    const found = r.stdout.toString().split("\n").filter(Boolean).sort();
    expect(found).toEqual(Object.keys(ALLOWED).filter((f) => found.includes(f)).sort());
    // And every entry still needs its place: an entry whose file no longer says it is taken out.
    expect(Object.keys(ALLOWED).filter((f) => !found.includes(f))).toEqual([]);
  });
});

describe("the engine's first start as Workshop (TEMPORARY)", () => {
  const OLD = { v: 1, model: { self: { name: "mac-a", uid: 501 }, install: { state: "installed", version: "4.0.0-rc.6" }, settings: { offers: { vm: true, host: false, github: true, noSecrets: false, ask: false }, caps: { macos: 1, linux: 2, host: 1 } }, peers: { "mac-b": { pairing: "paired" } }, items: { j1: {} }, services: { s: {} }, warm: { w: {} } }, shell: { addresses: { "mac-b": "mac-b" }, starts: [], running: true, boot: "x" } };
  const home = () => {
    const h = tmp("old-home-");
    mkdirSync(join(h, "Library/Application Support/taskbox/key"), { recursive: true });
    mkdirSync(join(h, "Library/Logs/taskbox"), { recursive: true });
    writeFileSync(join(h, "Library/Application Support/taskbox/state.json"), JSON.stringify(OLD));
    return h;
  };

  test("carries the settings, not the paired Macs or the work; then the old folder and logs go", () => {
    const h = home();
    const dir = join(h, "Library/Application Support/workshop");
    const said = carryOldSettings(h, dir);
    const got = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(got.model.settings).toEqual(OLD.model.settings);
    expect(got.model.install).toEqual(OLD.model.install);
    expect([got.model.peers, got.model.items, got.model.services, got.model.warm, got.shell.addresses]).toEqual([{}, {}, {}, {}, {}]);
    expect(existsSync(join(h, "Library/Application Support/taskbox"))).toBe(false);
    expect(existsSync(join(h, "Library/Logs/taskbox"))).toBe(false);
    expect(said[0]).toContain("pair your Macs again");
    expect(carryOldSettings(h, dir)).toEqual([]);
  });

  test("never writes over Workshop's own state; an unreadable old state is kept for a report", () => {
    const h = home();
    const dir = join(h, "Library/Application Support/workshop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), "mine");
    carryOldSettings(h, dir);
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe("mine");
    expect(existsSync(join(h, "Library/Application Support/taskbox"))).toBe(false);

    const h2 = home();
    writeFileSync(join(h2, "Library/Application Support/taskbox/state.json"), "{");
    const said = carryOldSettings(h2, join(h2, "Library/Application Support/workshop"));
    expect(said[0]).toContain("weren't carried");
    expect(existsSync(join(h2, "Library/Application Support/taskbox/state.json"))).toBe(true);
  });

  test("a job's old markers read as the new ones", () => {
    expect(["taskbox-step", "taskbox-step-end", "taskbox-progress", "workshop-step", "group"].map(fromOldMark)).toEqual(["workshop-step", "workshop-step-end", "workshop-progress", "workshop-step", "group"]);
  });
});

describe("the old runner group (TEMPORARY)", () => {
  test("is renamed, keeping its settings, rather than a second group made", async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    const sys = {
      timeout: () => AbortSignal.timeout(1000),
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({ method: init?.method ?? "GET", url, ...(init?.body ? { body: String(init.body) } : {}) });
        if (init?.method === "GET") return Response.json({ runner_groups: [{ id: 1, name: "Default", default: true, allows_public_repositories: false }, { id: 7, name: "taskbox", default: false, allows_public_repositories: false }] });
        return Response.json({}, { status: 200 });
      },
    };
    expect(await runnerGroup(sys, "t", "an-org")).toEqual({ id: 7, name: "workshop", isDefault: false, allowsPublic: false });
    expect(calls.slice(1)).toEqual([{ method: "PATCH", url: "https://api.github.com/orgs/an-org/actions/runner-groups/7", body: '{"name":"workshop"}' }]);
  });
});

describe("workshop tidy (TEMPORARY)", () => {
  const H1 = "A".repeat(40);
  const H2 = "b".repeat(40);
  const LIST = `Key Type Public Key Hash Prot Label\np-256-ne ${H1} none taskbox-device-1a2b taskbox-device-1a2b\np-256-ne ${H2} none taskbox-approver taskbox-approver\np-256-ne ${"C".repeat(40)} none workshop-device-9f9f workshop-device-9f9f\n`;
  const fake = (o: { list?: string; key?: boolean } = {}) => {
    const calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv);
      const code = argv[0] === SECURITY && argv[1] === "find-generic-password" ? (o.key ? 0 : 44) : 0;
      return { code, stdout: argv[1] === "list-ctk-identities" ? (o.list ?? LIST) : "", stderr: "" } as Awaited<ReturnType<Runner>>;
    };
    return { run, calls };
  };

  test("the old Secure Enclave keys, by their taskbox- labels only", () => {
    expect(oldIdentities(LIST)).toEqual([{ hash: H1, label: "taskbox-device-1a2b" }, { hash: H2.toUpperCase(), label: "taskbox-approver" }]);
  });

  test("lists the keys, the GitHub key and the old bundle's files, and deletes each on Enter", async () => {
    const h = tmp("tidy-home-");
    mkdirSync(join(h, "Library/Preferences"), { recursive: true });
    writeFileSync(join(h, "Library/Preferences/is.seams.taskbox.plist"), "x");
    writeFileSync(join(h, "Library/Preferences/is.seams.taskboxy.plist"), "not ours");
    const f = fake({ key: true });
    const left = await leftovers(f.run, h);
    expect(left.map((l) => l.what)).toEqual([
      `the Secure Enclave key taskbox-device-1a2b (${H1})`,
      `the Secure Enclave key taskbox-approver (${H2.toUpperCase()})`,
      "the old GitHub App key in your login keychain (taskbox-github-app)",
      "1 preference and cache files of is.seams.taskbox, and its privacy permissions",
    ]);
    const out: string[] = [];
    const io = { out: (l: string) => void out.push(l), tty: true, prompt: async () => "", leftovers: async () => left, call: async () => ({}), stream: async () => {}, sleep: async () => {} } as unknown as Io;
    expect(await main(["tidy", "--check"], io, () => 0)).toBe(1);
    expect(f.calls.filter((c) => c[1]?.startsWith("delete"))).toEqual([]);
    expect(await main(["tidy"], io, () => 0)).toBe(0);
    expect(f.calls).toContainEqual([SC_AUTH, "delete-ctk-identity", "-h", H1]);
    expect(f.calls).toContainEqual([SECURITY, "delete-generic-password", "-s", "taskbox-github-app"]);
    expect(f.calls).toContainEqual([TCCUTIL, "reset", "All", "is.seams.taskbox"]);
    expect(existsSync(join(h, "Library/Preferences/is.seams.taskbox.plist"))).toBe(false);
    expect(existsSync(join(h, "Library/Preferences/is.seams.taskboxy.plist"))).toBe(true);
  });

  test("nothing left: says so, and --check passes", async () => {
    const left = await leftovers(fake({ list: "" }).run, tmp("tidy-home-"));
    expect(left).toEqual([]);
    const out: string[] = [];
    const io = { out: (l: string) => void out.push(l), tty: false, prompt: async () => "", leftovers: async () => left } as unknown as Io;
    expect(await main(["tidy", "--check"], io, () => 0)).toBe(0);
    expect(out).toEqual(["Nothing of taskbox's is left on this Mac."]);
  });
});
