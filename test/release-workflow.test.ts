// The workflows' safety rules, read from the files themselves (a public repo's Actions): every action pinned by
// commit SHA, the token's rights given per job, no pull_request_target, no ${{ }} in a script, and the release's
// secrets read only by its release job, in the release environment, and only through a step's env.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PAGES_FEED } from "../release/channel.ts";

const REPO = join(import.meta.dir, "..");
type Step = { uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; if?: string };
type Job = { environment?: string | { name: string }; permissions?: Record<string, string>; steps?: Step[]; needs?: string; if?: string };
type Workflow = { on: Record<string, unknown>; permissions?: unknown; jobs: Record<string, Job> };
const read = (f: string) => readFileSync(join(REPO, f), "utf8");
const flows = readdirSync(join(REPO, ".github/workflows")).map((f) => ({ f: `.github/workflows/${f}`, text: read(`.github/workflows/${f}`) }));
const parse = (text: string) => Bun.YAML.parse(text) as Workflow;
const allSteps = (w: Workflow) => Object.entries(w.jobs).flatMap(([job, j]) => (j.steps ?? []).map((s) => ({ job, s })));
const action = Bun.YAML.parse(read(".github/actions/bun/action.yml")) as { runs: { steps: Step[] } };

describe("every workflow", () => {
  test("pins each action by its full commit SHA, or is this repo's own", () => {
    const uses = [...flows.flatMap(({ text }) => allSteps(parse(text)).map((x) => x.s.uses)), ...action.runs.steps.map((s) => s.uses)].filter((u): u is string => !!u);
    expect(uses.length).toBeGreaterThan(5);
    for (const u of uses) expect({ u, pinned: /^\.\/\.github\/actions\/[a-z-]+$/.test(u) || /^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/.test(u) }).toEqual({ u, pinned: true });
  });

  test("the Bun action takes bun at its versions.json pin through scripts/fetch.sh, and pins nothing itself", () => {
    const run = action.runs.steps[0]!.run!;
    expect(run).toContain('scripts/fetch.sh "$pin"');
    expect(run).toMatch(/pin=bun;.*pin=bunLinux;/);
    expect(run).not.toMatch(/[0-9a-f]{64}|\d+\.\d+\.\d+|https:/);
  });

  test("has no pull_request_target, sets the token's rights at the top, and none above read except per job", () => {
    for (const { f, text } of flows) {
      const w = parse(text);
      expect({ f, prt: "pull_request_target" in w.on || text.includes("pull_request_target") }).toEqual({ f, prt: false });
      expect({ f, top: w.permissions }).toEqual({ f, top: f.endsWith("release.yml") ? {} : { contents: "read" } });
    }
  });

  test("puts no ${{ }} in a script: values reach run: only through env", () => {
    for (const { f, text } of flows) for (const { job, s } of allSteps(parse(text))) if (s.run) expect({ f, job, run: s.run.slice(0, 60), interpolates: s.run.includes("${{") }).toEqual({ f, job, run: s.run.slice(0, 60), interpolates: false });
    for (const s of action.runs.steps) expect(s.run?.includes("${{") ?? false).toBe(false);
  });

  test("reads secrets only in a step's env, and the release's only in the release environment", () => {
    for (const { f, text } of flows) {
      const w = parse(text);
      for (const [name, j] of Object.entries(w.jobs)) {
        const env = typeof j.environment === "string" ? j.environment : j.environment?.name;
        for (const s of j.steps ?? []) {
          for (const v of Object.values(s.with ?? {})) expect(String(v)).not.toContain("secrets.");
          for (const [k, v] of Object.entries(s.env ?? {})) {
            if (!v.includes("secrets.")) continue;
            expect(v).toBe(`\${{ secrets.${k} }}`);
            // CI's one secret is the name search's word list, read only by the PR check's search step.
            const allowed = f.endsWith("release.yml") ? env === "release" && name === "release" : name === "pr-check" && k === "NAME_SEARCH";
            expect({ f, job: name, k, allowed }).toEqual({ f, job: name, k, allowed: true });
          }
        }
        const jobText = JSON.stringify({ ...j, steps: (j.steps ?? []).map((s) => ({ ...s, env: undefined })) });
        expect({ f, job: name, outside: jobText.includes("secrets.") }).toEqual({ f, job: name, outside: false });
      }
    }
  });
});

describe("the release workflow", () => {
  const w = parse(read(".github/workflows/release.yml"));
  const steps = w.jobs.release!.steps!;
  const named = (part: string) => steps.find((s) => (s as { name?: string }).name?.includes(part))!;

  test("runs only from a v* tag, one at a time, in the release environment, with only what it writes", () => {
    expect(w.on).toEqual({ push: { tags: ["v*"] } });
    expect(Object.keys(w.jobs)).toEqual(["release"]);
    expect(w.jobs.release!.environment).toBe("release");
    expect(w.jobs.release!.permissions).toEqual({ contents: "write", "pull-requests": "read" });
  });

  test("each secret is read by the one step that needs it, and none is a Sparkle key", () => {
    expect(Object.keys(named("signing keychain").env!)).toEqual(["DEVELOPER_ID_P12", "DEVELOPER_ID_P12_PASSWORD"]);
    expect(Object.keys(named("notarized").env!)).toEqual(["NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER", "DEVELOPER_ID_PROFILE"]);
    for (const s of steps) if (s.run?.includes("set -x")) throw new Error("a step traces its commands, secrets and all");
    for (const { f, text } of flows) expect({ f, sparkleKey: /SPARKLE_ED_KEY|ed-key-file|sign_update/.test(text) }).toEqual({ f, sparkleKey: false });
    expect(read("release/setup-github.sh")).not.toContain("SPARKLE_ED_KEY");
  });

  test("builds and notarizes, writes the appcast unsigned, and always leaves a draft for the owner to sign and publish", () => {
    expect(named("notarized").run).toContain('release/build.sh "$RUNNER_TEMP/out" --notarize');
    expect(named("appcast").run).toContain('bun release/appcast.ts "$VERSION" "$zip"');
    // The items already published: the channel's feed, or Pages' until the channel has one.
    expect(named("appcast").run).toContain(`for feed in "$(plutil -extract SUFeedURL raw -o - app/Info.plist)" ${PAGES_FEED}; do`);
    expect(named("The release").run).toContain('flags=(--draft --verify-tag');
    expect(named("The release").run).toContain('[[ "$VERSION" != *-rc.* ]] || flags+=(--prerelease)');
    expect(named("The bridge").if).toBe("steps.check.outputs.bridge == 'true'");
    expect(steps.some((s) => s.uses?.includes("pages"))).toBe(false);
  });
});

describe("the pages workflow", () => {
  const w = parse(read(".github/workflows/pages.yml"));
  const j = w.jobs.pages!;

  test("serves the newest published release's signed appcast.xml, when one is published or by hand (a rollback), and nothing else", () => {
    expect(w.on).toEqual({ release: { types: ["published"] }, workflow_dispatch: null });
    expect(Object.keys(w.jobs)).toEqual(["pages"]);
    expect(j.environment).toMatchObject({ name: "github-pages" });
    expect(j.permissions).toEqual({ contents: "read", pages: "write", "id-token": "write" });
    expect(j.steps!.map((s) => s.uses?.split("@")[0])).toEqual([undefined, "actions/upload-pages-artifact", "actions/deploy-pages"]);
    expect(j.steps![0]!.run).toContain("gh release list --exclude-drafts");
    expect(j.steps![0]!.run).toContain('gh release download "$TAG" --pattern appcast.xml');
    expect(j.steps![0]!.run).toContain("sparkle-signatures");
  });
});

describe("the release's keys and pins", () => {
  test("the app pins Sparkle's feed and checks every hour, with automatic installs and the archive checked before it is unpacked", () => {
    const plist = read("app/Info.plist");
    for (const k of ["SUFeedURL</key><string>https://releases.seams.is/taskbox/appcast.xml<", "SUEnableAutomaticChecks</key><true/>", "SUAutomaticallyUpdate</key><true/>", "SUVerifyUpdateBeforeExtraction</key><true/>", "SUScheduledCheckInterval</key><integer>3600<", "SUEnableSystemProfiling</key><false/>", "SUPublicEDKey</key>"]) expect(plist).toContain(k);
  });

  test("the app takes only a feed signed by the key it pins, with no recovery to an unsigned feed", () => {
    const plist = read("app/Info.plist");
    expect(plist).toContain("<key>SURequireSignedFeed</key><true/>");
    expect(plist).toContain("<key>SUSignedFeedFailureExpirationInterval</key><integer>0</integer>");
    expect(read(".github/workflows/release.yml")).toContain("app/Info.plist pins no Sparkle key (SUPublicEDKey)");
  });

  test("Sparkle is pinned by hash, embedded without its XPC services, and signed inside out", () => {
    const pins = JSON.parse(read("versions.json")) as { sparkle: { version: string; url: string; sha256: string } };
    expect(pins.sparkle.url).toBe(`https://github.com/sparkle-project/Sparkle/releases/download/${pins.sparkle.version}/Sparkle-${pins.sparkle.version}.tar.xz`);
    expect(pins.sparkle.sha256).toMatch(/^[0-9a-f]{64}$/);
    const b = read("app/build.sh");
    expect(b).toContain('sparkle=$("$repo/scripts/fetch.sh" sparkle)');
    expect(b).toContain('rm -rf "$app/Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices"');
    expect(b).toContain('for f in "$fw/Autoupdate" "$fw/Updater.app" "$app/Contents/Frameworks/Sparkle.framework"; do');
    expect(b).not.toMatch(/codesign[^\n]*--deep[^\n]*--sign/);
    expect(b).toContain('[ "$kind" = release ] || /usr/bin/plutil -remove SUFeedURL "$app/Contents/Info.plist"');
  });

  test("a signed release embeds its provisioning profile and claims its keychain group; without the profile it stops before building; dev and ad hoc builds claim nothing", () => {
    const b = read("app/build.sh");
    const early = b.indexOf('if [ -n "${IDENTITY:-}" ] && [ "$kind" = release ] && [ ! -f "${PROFILE:-}" ]; then');
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(b.indexOf("swiftc"));
    expect(b).toContain("DEVELOPER_ID_PROFILE secret");
    expect(b).toContain('cp "$PROFILE" "$app/Contents/embedded.provisionprofile"');
    expect(b).toContain('app_ents=(--entitlements "$out/Taskbox.entitlements")');
    // Only the signed release's app signing takes app_ents; the ad hoc app is signed without it.
    expect(b).toContain('if [ "${sign[*]}" = "--sign -" ]; then /usr/bin/codesign --force "${sign[@]}" "$app"');
    expect(b).toContain('"${sign[@]}" ${app_ents[@]+"${app_ents[@]}"} "$app"; fi');
    expect(read("app/Taskbox.entitlements")).toContain("<key>keychain-access-groups</key><array><string>TEAMID.BUNDLEID</string></array>");
    expect(read(".github/workflows/release.yml")).toContain('[ -n "$DEVELOPER_ID_PROFILE" ] || { echo "::error::the DEVELOPER_ID_PROFILE secret is missing');
    expect(read("release/setup-github.sh")).toContain("put DEVELOPER_ID_PROFILE");
  });

  test("the release run's keychain takes only identities of the team the app pins", () => {
    const k = read("release/ci-keychain.sh");
    expect(k).toContain('($TEAM)\\"\\$/\\1/p"');
    expect(read(".github/workflows/release.yml")).toContain('release/ci-keychain.sh "$RUNNER_TEMP/signing.keychain-db" "$TEAM" >> "$GITHUB_ENV"');
  });
});
