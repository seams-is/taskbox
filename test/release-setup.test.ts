// release/setup.ts with fakes for gh, security, xcode-select and Sparkle's generate_keys: never the real Keychain.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Deps, setup } from "../release/setup.ts";
import { sparkleTool } from "../release/publish.ts";
import { TEAM } from "../src/shell/update/app.ts";
import { tmp } from "./tmpclean.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER = Buffer.alloc(32, 9).toString("base64");
const plist = (k: string) => `<dict>\n  <key>SUPublicEDKey</key><string>${k}</string>\n</dict>`;
// A self-signed certificate's PEM, valid until 2036; the "soon" case moves the clock instead.
const PEM = readFileSync(join(import.meta.dir, "fixtures", "setup-cert.pem"), "utf8");

function world(o: { keychain?: string; answers?: string[]; plist?: string; ids?: string[]; gh?: (a: string[]) => { code: number; stdout?: string; stderr?: string }; now?: Date; files?: string[]; denied?: boolean } = {}) {
  let keychain = o.keychain;
  const calls: string[][] = [];
  const lines: string[] = [];
  const answers = [...(o.answers ?? [])];
  const files = new Set(o.files ?? []);
  const ids = o.ids ?? [`Developer ID Application: Owner (${TEAM})`, `Developer ID Installer: Owner (${TEAM})`];
  let github = 0;
  const d: Deps = {
    gh: async (a) => {
      calls.push(["gh", ...a]);
      const r = o.gh?.(a) ?? { code: 0, stdout: "" };
      return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    tool: async (p, a) => {
      calls.push([p, ...a]);
      if (p === "/usr/bin/xcode-select") return { code: 0, stdout: "/Library/Developer/CommandLineTools\n", stderr: "" };
      if (a[0] === "find-identity") return { code: 0, stdout: ids.map((n, i) => `  ${i + 1}) ABCDEF "${n}"`).join("\n") + `\n     ${ids.length} valid identities found\n`, stderr: "" };
      if (a[0] === "find-certificate") return { code: 0, stdout: PEM, stderr: "" };
      return { code: 9, stdout: "", stderr: "unexpected" };
    },
    generateKeys: async (a) => {
      calls.push(["generate_keys", ...a]);
      if (a[0] === "-p" && o.denied) return { code: 1, stdout: "", stderr: "ERROR! User canceled the operation. (-128)" };
      if (a[0] === "-p") return keychain ? { code: 0, stdout: `${keychain}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "ERROR! There's no existing key" };
      if (a[0] === "-f") keychain = OTHER;
      if (a.length === 0) keychain = KEY;
      if (a[0] === "-x") files.add(a[1]!);
      return { code: 0, stdout: "", stderr: "" };
    },
    setupGithub: async () => (github++, 0),
    bunVersion: "1.4.4",
    bunPin: "1.4.4",
    plist: o.plist ?? plist(KEY),
    exists: (p) => files.has(p),
    now: o.now ?? new Date("2026-12-11T00:00:00Z"),
    out: (l) => lines.push(l),
    ask: async () => answers.shift(),
  };
  return { d, calls, out: () => lines.join("\n"), github: () => github, keychain: () => keychain };
}

describe("release/setup.ts", () => {
  test("a cancelled Keychain prompt stops, and never offers to make a new key", async () => {
    const w = world({ denied: true, answers: ["n"] });
    expect(await setup(w.d)).toBe(1);
    expect(w.out()).toContain("cancelled or denied, run this again and allow it");
    expect(w.calls).not.toContainEqual(["generate_keys"]);
  });

  test("an interrupted run, re-run: the made key is found, unpinned, and backed up if not already", async () => {
    const w = world({ keychain: KEY, plist: plist("SPARKLE_PUBLIC_KEY"), answers: ["b", "/Volumes/USB/key", "no", "no"] });
    expect(await setup(w.d)).toBe(0);
    expect(w.calls).toContainEqual(["generate_keys", "-x", "/Volumes/USB/key"]);
    expect(w.calls).not.toContainEqual(["generate_keys"]);
  });

  test("a set-up Mac: every step passes, changes nothing, then hands over to setup-github.sh", async () => {
    const w = world({ keychain: KEY, answers: ["y"] });
    expect(await setup(w.d)).toBe(0);
    expect(w.out()).toContain("app/Info.plist pins it");
    expect(w.out()).toContain(`Developer ID Installer: Owner (${TEAM}): expires`);
    expect(w.github()).toBe(1);
    expect(w.calls.filter((c) => c[0] === "generate_keys")).toEqual([["generate_keys", "-p"]]);
  });

  test("no key and a placeholder pin: makes one, backs it up where asked, prints the change", async () => {
    const w = world({ plist: plist("SPARKLE_PUBLIC_KEY"), answers: ["n", "/Volumes/USB/existing", "/Volumes/USB/key", "no", "no"], files: ["/Volumes/USB/existing"] });
    expect(await setup(w.d)).toBe(0);
    expect(w.calls).toContainEqual(["generate_keys", "-x", "/Volumes/USB/key"]);
    expect(w.calls).not.toContainEqual(["generate_keys", "-x", "/Volumes/USB/existing"]);
    expect(w.out()).toContain("Move /Volumes/USB/key offline");
    expect(w.out()).toContain(`<string>${KEY}</string>`);
    expect(w.calls.some((c) => c[0] === "gh" && c[1] === "pr")).toBe(false);
    expect(w.github()).toBe(0);
  });

  test("restores from a backup file", async () => {
    const w = world({ plist: plist(OTHER), answers: ["r", "/b/key", "n"], files: ["/b/key"] });
    expect(await setup(w.d)).toBe(0);
    expect(w.calls).toContainEqual(["generate_keys", "-f", "/b/key"]);
    expect(w.out()).toContain("app/Info.plist pins it");
  });

  test("a different pinned key: warns loudly and leaves it unless the owner types replace", async () => {
    const w = world({ keychain: KEY, plist: plist(OTHER), answers: ["y", "n"] });
    expect(await setup(w.d)).toBe(0);
    expect(w.out()).toContain("WARNING: app/Info.plist pins ANOTHER Sparkle key");
    expect(w.out()).toContain("every Mac must");
    expect(w.calls.some((c) => c[0] === "gh" && c[1] !== "--version" && c[1] !== "auth")).toBe(false);
  });

  test("opens the pin PR when asked, with the key in app/Info.plist on a branch", async () => {
    const main = plist("SPARKLE_PUBLIC_KEY");
    const w = world({
      keychain: KEY,
      plist: main,
      answers: ["y", "y", "n"],
      gh: (a) => {
        if (a[1]?.endsWith("/git/ref/heads/main")) return { code: 0, stdout: "abc123\n" };
        if (a[1]?.includes("/git/ref/heads/sparkle-key")) return { code: 1, stderr: "Not Found" };
        if (a[1]?.includes("contents/app/Info.plist?ref=main")) return { code: 0, stdout: JSON.stringify({ sha: "s1", content: Buffer.from(main).toString("base64") }) };
        if (a[0] === "pr") return { code: 0, stdout: "https://github.com/seams-is/taskbox/pull/99\n" };
        return { code: 0 };
      },
    });
    expect(await setup(w.d)).toBe(0);
    const put = w.calls.find((c) => c.includes("PUT"))!;
    const content = put.find((x) => x.startsWith("content="))!.slice(8);
    expect(Buffer.from(content, "base64").toString()).toBe(plist(KEY));
    expect(w.out()).toContain("pull/99");
  });

  test("missing tools and identities stop with what to do", async () => {
    let w = world({ gh: (a) => (a[0] === "auth" ? { code: 1, stderr: "not logged in" } : { code: 0 }) });
    expect(await setup(w.d)).toBe(1);
    expect(w.out()).toContain("Run gh auth login");
    w = world({ keychain: KEY, answers: [] });
    w.d.bunVersion = "1.3.0";
    expect(await setup(w.d)).toBe(1);
    expect(w.out()).toContain("bun-v1.4.4");
    w = world({ keychain: KEY, ids: [`Developer ID Application: Owner (${TEAM})`, "Developer ID Installer: Someone (OTHERTEAM)"] });
    expect(await setup(w.d)).toBe(1);
    expect(w.out()).toContain("no Developer ID Installer identity");
    w = world({ answers: ["x"] });
    expect(await setup(w.d)).toBe(1);
    expect(w.out()).toContain("no Sparkle key was restored or made");
  });

  test("warns when an identity expires within 90 days", async () => {
    const w = world({ keychain: KEY, answers: ["n"], now: new Date("2036-10-01T00:00:00Z") });
    expect(await setup(w.d)).toBe(0);
    expect(w.out()).toMatch(/WARNING Developer ID Application.*expires/);
  });
});

test("sparkleTool takes generate_keys from the pinned Sparkle's cache, as sign_update", async () => {
  const cache = tmp("taskbox-setup-cache-");
  const sha = JSON.parse(readFileSync(join(import.meta.dir, "..", "versions.json"), "utf8")).sparkle.sha256;
  const dir = join(cache, "taskbox-build", `sparkle-${sha}`);
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "Sparkle.framework"));
  writeFileSync(join(dir, "bin", "generate_keys"), "");
  const was = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  try {
    const run = async () => ({ code: 1, stdout: "", stderr: "no network in tests" });
    expect(await sparkleTool(join(import.meta.dir, ".."), "generate_keys", () => {}, run)).toBe(join(dir, "bin", "generate_keys"));
  } finally {
    if (was === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = was;
  }
});

describe("sparkleTool fetching the pinned Sparkle", () => {
  const root = join(import.meta.dir, "..");
  async function fetch(run: (c: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) {
    const cache = tmp("taskbox-setup-fetch-");
    const was = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    try {
      return await sparkleTool(root, "generate_keys", () => {}, run).then(() => "ok", (e: Error) => e.message);
    } finally {
      if (was === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = was;
    }
  }
  test("a network failure says to check the network", async () => {
    expect(await fetch(async () => ({ code: 6, stdout: "", stderr: "curl: (6) Could not resolve host" }))).toContain("Check the network, then run this again");
  });
  test("a download that doesn't match its pin isn't used", async () => {
    const msg = await fetch(async (c) => {
      writeFileSync(c[c.indexOf("-o") + 1]!, "not sparkle");
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(msg).toContain("doesn't match its sha256 pin");
  });
});
