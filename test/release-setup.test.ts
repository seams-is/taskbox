// release/setup.ts with fakes for gh, security, xcode-select and Sparkle's generate_keys: never the real Keychain.
import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, type Deps, setup } from "../release/setup.ts";
import { sparkleTool } from "../release/publish.ts";
import { TEAM } from "../src/shell/update/app.ts";
import { tmp } from "./tmpclean.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER = Buffer.alloc(32, 9).toString("base64");
const plist = (k: string) => `<dict>\n  <key>SUPublicEDKey</key><string>${k}</string>\n</dict>`;
// A self-signed certificate's PEM, valid until 2036; the "soon" case moves the clock instead.
const PEM = readFileSync(join(import.meta.dir, "fixtures", "setup-cert.pem"), "utf8");
// An older certificate of the same name, as after a renewal: find-certificate -a lists it too, and it isn't used.
const OLD_PEM = readFileSync(join(import.meta.dir, "fixtures", "setup-cert-old.pem"), "utf8");
const SHA1 = new X509Certificate(PEM).fingerprint.replace(/:/g, "");
const OLD_SHA1 = new X509Certificate(OLD_PEM).fingerprint.replace(/:/g, "");

function world(o: { old?: string[]; keychain?: string; answers?: string[]; plist?: string; ids?: string[]; gh?: (a: string[]) => { code: number; stdout?: string; stderr?: string }; now?: Date; files?: string[]; fail?: Record<string, string>; githubCheck?: number } = {}) {
  let keychain = o.keychain;
  const calls: string[][] = [];
  const lines: string[] = [];
  const answers = [...(o.answers ?? [])];
  const files = new Set(o.files ?? []);
  const ids = o.ids ?? [`Developer ID Application: Owner (${TEAM})`, `Developer ID Installer: Owner (${TEAM})`];
  let github = 0;
  const githubArgs: string[][] = [];
  const d: Deps = {
    gh: async (a) => {
      calls.push(["gh", ...a]);
      const r = o.gh?.(a) ?? { code: 0, stdout: "" };
      return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    tool: async (p, a) => {
      calls.push([p, ...a]);
      if (p === "/usr/bin/xcode-select") return { code: 0, stdout: "/Library/Developer/CommandLineTools\n", stderr: "" };
      // o.old: identities listed again with the older certificate (expires 2027-01-10), as after a renewal.
      const all = [...ids.map((n) => [SHA1, n]), ...(o.old ?? []).map((n) => [OLD_SHA1, n])];
      if (a[0] === "find-identity") return { code: 0, stdout: all.map(([h, n], i) => `  ${i + 1}) ${h} "${n}"`).join("\n") + `\n     ${all.length} valid identities found\n`, stderr: "" };
      if (a[0] === "find-certificate") return { code: 0, stdout: OLD_PEM + PEM, stderr: "" };
      return { code: 9, stdout: "", stderr: "unexpected" };
    },
    generateKeys: async (a) => {
      calls.push(["generate_keys", ...a]);
      const mode = a[0] ?? "new";
      if (o.fail?.[mode] !== undefined) return { code: 1, stdout: o.fail[mode]!, stderr: "" };
      if (a[0] === "-p") return keychain ? { code: 0, stdout: `${keychain}\n`, stderr: "" } : { code: 1, stdout: "ERROR: No existing signing key found!\n", stderr: "" };
      if (a[0] === "-f") keychain = OTHER;
      if (a.length === 0) keychain = KEY;
      if (a[0] === "-x") files.add(a[1]!);
      return { code: 0, stdout: "", stderr: "" };
    },
    setupGithub: async (a = []) => (github++, githubArgs.push(a), o.githubCheck ?? 0),
    root: "/repo",
    bunVersion: "1.4.4",
    bunPin: "1.4.4",
    plist: o.plist ?? plist(KEY),
    exists: (p) => files.has(p),
    now: o.now ?? new Date("2026-12-11T00:00:00Z"),
    out: (l) => lines.push(l),
    ask: async () => answers.shift(),
  };
  return { d, calls, out: () => lines.join("\n"), github: () => github, githubArgs, keychain: () => keychain };
}

describe("release/setup.ts", () => {
  // generate_keys's own failure output, verbatim from Sparkle 2.10.1's generate_keys/main.swift: each one is
  // mapped to what happened and what to do, and none of them is taken for "no key" (no new key is ever offered).
  const E = "ERROR: ";
  const cases: [string, string, Record<string, string>, string[], string][] = [
    ["a cancelled Keychain prompt", "-p", { "-p": `\u001b[1;91mERROR:\u001b[0m User canceled the authorization request.\n\nTo retry, run this tool again.\n` }, [], "click Allow when macOS asks"],
    ["Keychain access denied", "-p", { "-p": `${E}Access denied. Can't check existing keys in the keychain.\n\nGo to Keychain Access.app, lock the login keychain, then unlock it again.\n` }, [], "lock the login keychain, unlock it again"],
    ["the Keychain blocked (SSH)", "-p", { "-p": `${E}The operating system has blocked access to the Keychain.\n\nYou may be trying to run this command from a script over SSH, which is not supported.\n` }, [], "not over SSH"],
    ["a corrupt key item", "-p", { "-p": `${E}Item found, but is corrupt or has been overwritten!\n\nPlease delete the existing item from the keychain and try again.\n` }, [], "Sparkle key in your login Keychain is damaged"],
    ["a stored key of the wrong length", "-p", { "-p": `${E}Stored private key must be 32 or 96 bytes (for the older format) decoded. Instead it is 12 bytes decoded.\n` }, [], "is damaged"],
    ["an unknown Keychain error", "-p", { "-p": `Unable to access an existing item in the Keychain due to an unknown error: -67671.\n\nYou can look up this error at <https://osstatus.com/search/results?search=-67671>\n` }, [], "returned error -67671"],
    ["a duplicate on create", "new", { new: `Generating a new signing key. This may take a moment, depending on your machine.\n${E}You already have a conflicting key in your Keychain which was not found during lookup.\n` }, ["n"], "couldn't be read"],
    ["denied on create", "new", { new: `${E}System denied access to the Keychain. Unable to save the new key.\nGo to Keychain Access.app, lock the login keychain, then unlock it again.\n` }, ["n"], "lock the login keychain"],
    ["no random seed", "new", { new: `${E}Unable to initialize random seed. Try restarting your computer.\n` }, ["n"], "Restart the Mac"],
    ["an unknown error on save", "new", { new: `${E}The key could not be saved to the Keychain due to an unknown error: -34018.\n\nYou can look up this error at <https://osstatus.com/search/results?search=-34018>\n` }, ["n"], "returned error -34018"],
    ["a backup file that isn't one", "-f", { "-f": `${E}Failed to decode base64 encoded key data from: hello\n` }, ["r", "/b/key"], "isn't a Sparkle key backup"],
    ["an unreadable backup file", "-f", { "-f": `${E}Failed to read private-key-file: The file couldn't be opened.\n` }, ["r", "/b/key"], "isn't a Sparkle key backup"],
    ["a backup key of the wrong length", "-f", { "-f": `${E}Imported key must be 32 or 96 bytes (for the older format) decoded. Instead it is 5 bytes decoded.\n` }, ["r", "/b/key"], "isn't a Sparkle key backup"],
    ["a duplicate on restore", "-f", { "-f": `Importing signing key..\n\n${E}You already have a conflicting key in your Keychain which was not found during lookup.\n` }, ["r", "/b/key"], "couldn't be read"],
    ["a backup that can't be written", "-x", { "-x": `${E}Failed to write exported file: You don't have permission.\n` }, ["n", "/Volumes/USB/key"], "Check the drive is plugged in"],
    ["output this doesn't know", "-p", { "-p": `${E}Something new\n` }, [], "report it"],
  ];
  for (const [name, mode, fail, answers, says] of cases)
    test(`generate_keys: ${name} (${mode}) stops with what to do`, async () => {
      const w = world({ fail, answers, files: ["/b/key"], plist: plist("SPARKLE_PUBLIC_KEY") });
      expect(await setup(w.d)).toBe(1);
      expect(w.out()).toContain(says);
      if (mode === "-p") expect(w.calls).not.toContainEqual(["generate_keys"]);
      expect(w.github()).toBe(0);
    });

  test("generate_keys -x onto a file that appeared meanwhile: asks for another path", async () => {
    let once = true;
    const w = world({ plist: plist("SPARKLE_PUBLIC_KEY"), answers: ["n", "/Volumes/USB/a", "/Volumes/USB/b", "no", "no"] });
    const gk = w.d.generateKeys;
    w.d.generateKeys = async (a) => (a[0] === "-x" && once ? ((once = false), { code: 1, stdout: `ERROR: private-key-file already exists: ${a[1]}\n`, stderr: "" }) : gk(a));
    expect(await setup(w.d)).toBe(0);
    expect(w.out()).toContain("Pick another path");
    expect(w.calls).toContainEqual(["generate_keys", "-x", "/Volumes/USB/b"]);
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
    expect(w.out()).not.toContain("WARNING"); // the renewed certificate, not the old one next to it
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
        if (a[0] === "pr") return { code: 0, stdout: "https://github.com/seams-is/workshop/pull/99\n" };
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
    expect(w.out()).toContain("Workshop pins 1.4.4");
    expect(w.out()).toContain('"$(scripts/fetch.sh bun)/bun-darwin-aarch64/bun" release/setup.ts');
    expect(w.out()).not.toContain("curl");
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

  test("an older identity beside its renewal: no expiry warning, one note to delete it and check the .p12", async () => {
    const app = `Developer ID Application: Owner (${TEAM})`;
    const w = world({ keychain: KEY, answers: ["n"], old: [app] });
    expect(await setup(w.d)).toBe(0);
    expect(w.out()).not.toContain("WARNING");
    expect(w.out()).toContain(`${app}: expires 2027-01-10`);
    const notes = w.out().split("\n").filter((l) => l.includes("NOTE"));
    expect(notes).toEqual([expect.stringContaining(`"${app}" is here 2 times (expiring 2036-12-08, and 2027-01-10)`)]);
    expect(notes[0]).toContain("in Keychain Access, My Certificates, delete the older one");
    expect(notes[0]).toContain("DEVELOPER_ID_P12");
    expect(notes[0]).toContain("bash release/setup-github.sh --secrets");
    // The older one alone is the newest of its kind: it is the one to renew.
    const alone = world({ keychain: KEY, answers: ["n"], ids: [`Developer ID Installer: Owner (${TEAM})`], old: [app] });
    expect(await setup(alone.d)).toBe(0);
    expect(alone.out()).toContain(`WARNING ${app}: expires 2027-01-10, in 30 days`);
    expect(alone.out()).not.toContain("NOTE");
  });
});

describe("sparkleTool: Sparkle at its pin, through scripts/fetch.sh", () => {
  const root = join(import.meta.dir, "..");
  test("takes the tool from the folder fetch.sh names", async () => {
    const dir = tmp("workshop-setup-sparkle-");
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "generate_keys"), "");
    const asked: string[][] = [];
    const run = async (c: string[]) => (asked.push(c), { code: 0, stdout: `${dir}\n`, stderr: "" });
    expect(await sparkleTool(root, "generate_keys", () => {}, run)).toBe(join(dir, "bin", "generate_keys"));
    expect(asked).toEqual([["/bin/bash", join(root, "scripts", "fetch.sh"), "sparkle"]]);
  });
  test("a fetch that fails says what fetch.sh said, and that nothing was signed", async () => {
    const lines: string[] = [];
    const run = async () => ({ code: 1, stdout: "", stderr: "fetch.sh: failed while downloading sparkle: Check the network, then run this again." });
    const msg = await sparkleTool(root, "generate_keys", (l) => void lines.push(l), run).then(() => "ok", (e: Error) => e.message);
    expect(msg).toContain("Check the network");
    expect(msg).toContain("Nothing was signed");
    expect(lines.join("\n")).toContain("failed while downloading sparkle");
  });
});

describe("setup.ts --check", () => {
  const changing = (c: string[]) => (c[0] === "generate_keys" && c[1] !== "-p") || (c[0] === "gh" && c.some((x) => ["POST", "PUT", "create"].includes(x)));
  test("all there: every part ok, GitHub checked by setup-github.sh --check, nothing changed or asked", async () => {
    const w = world({ keychain: KEY });
    expect(await check(w.d)).toBe(0);
    expect(w.githubArgs).toEqual([["--check"]]);
    expect(w.calls.filter(changing)).toEqual([]);
    expect(w.out()).toContain("the Sparkle key in your login Keychain is the one the app pins");
    expect(w.out()).toContain("everything a release needs is here. Nothing was changed.");
  });
  test("each part that needs you says so, and the rest are still checked", async () => {
    const w = world({ keychain: OTHER, ids: [`Developer ID Application: Owner (${TEAM})`], githubCheck: 1, files: ["/repo/signers/allowed_signers"] });
    expect(await check(w.d)).toBe(1);
    const out = w.out();
    expect(out).toContain("MISSING  the Sparkle key in your login Keychain");
    expect(out).toContain("MISSING  your login Keychain has no Developer ID Installer identity");
    expect(out).toContain("NOTE     still here: /repo/signers/allowed_signers");
    expect(out).toContain("MISSING  release/setup-github.sh --check found something missing");
    expect(out).toContain("3 parts need you (above). Nothing was changed.");
    expect(w.calls.filter(changing)).toEqual([]);
  });
  test("no Sparkle key says how to restore it", async () => {
    const w = world();
    expect(await check(w.d)).toBe(1);
    expect(w.out()).toContain("there is no Sparkle key in your login Keychain. Run bun release/setup.ts to restore it");
  });
});
