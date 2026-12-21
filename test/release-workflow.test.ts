// The workflows' safety rules, read from the files themselves (a public repo's Actions): every action pinned by
// commit SHA, the token's rights given per job, no pull_request_target, no ${{ }} in a script, and the release's
// secrets read only by its release job, in the release environment, and only through a step's env; release-on-merge
// passes them to it by name and reads none itself.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
type Step = { uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; if?: string };
type Job = { environment?: string | { name: string }; permissions?: Record<string, string>; steps?: Step[]; needs?: string | string[]; if?: string; uses?: string; with?: Record<string, string>; secrets?: Record<string, string>; outputs?: Record<string, string> };
type Workflow = { on: Record<string, unknown>; permissions?: unknown; concurrency?: unknown; jobs: Record<string, Job> };
const SECRETS = ["DEVELOPER_ID_P12", "DEVELOPER_ID_P12_PASSWORD", "NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER", "DEVELOPER_ID_PROFILE"];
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
        // release-on-merge's call of release.yml passes the release's secrets by name, each as itself, and nothing else.
        if (f.endsWith("release-on-merge.yml") && name === "release") {
          expect(j.uses).toBe("./.github/workflows/release.yml");
          expect(j.secrets).toEqual(Object.fromEntries(SECRETS.map((k) => [k, `\${{ secrets.${k} }}`])));
        }
        const jobText = JSON.stringify({ ...j, secrets: f.endsWith("release-on-merge.yml") && name === "release" ? undefined : j.secrets, steps: (j.steps ?? []).map((s) => ({ ...s, env: undefined })) });
        expect({ f, job: name, outside: jobText.includes("secrets.") }).toEqual({ f, job: name, outside: false });
      }
    }
  });
});

describe("the release workflow", () => {
  const w = parse(read(".github/workflows/release.yml"));
  const steps = w.jobs.release!.steps!;
  const named = (part: string) => steps.find((s) => (s as { name?: string }).name?.includes(part))!;

  test("runs only when release-on-merge calls it with the tag, in the release environment, with only what it writes", () => {
    const call = w.on.workflow_call as { inputs: Record<string, { required: boolean; type: string }>; secrets: Record<string, { required: boolean }> };
    expect(Object.keys(w.on)).toEqual(["workflow_call"]);
    expect(call.inputs).toEqual({ tag: expect.objectContaining({ required: true, type: "string" }) });
    expect(Object.keys(call.secrets)).toEqual(SECRETS);
    expect(Object.keys(w.jobs)).toEqual(["release"]);
    expect(steps[0]!.with!.ref).toBe("refs/tags/${{ inputs.tag }}");
    expect(named("its tag is on main").run).toContain('git merge-base --is-ancestor "$SHA" FETCH_HEAD');
    expect(w.jobs.release!.environment).toBe("release");
    expect(w.jobs.release!.permissions).toEqual({ contents: "write", "pull-requests": "read" });
  });

  test("each secret is read by the one step that needs it, and none is a Sparkle key", () => {
    expect(Object.keys(named("signing keychain").env!)).toEqual(["DEVELOPER_ID_P12", "DEVELOPER_ID_P12_PASSWORD"]);
    expect(Object.keys(named("notarized").env!)).toEqual(["NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER", "DEVELOPER_ID_PROFILE"]);
    expect(Object.keys(named("Go stage 0").env!)).toEqual(["GH_TOKEN", "NOTARY_KEY", "NOTARY_KEY_ID", "NOTARY_ISSUER"]);
    for (const s of steps) if (s.run?.includes("set -x")) throw new Error("a step traces its commands, secrets and all");
    for (const { f, text } of flows) expect({ f, sparkleKey: /SPARKLE_ED_KEY|ed-key-file|sign_update/.test(text) }).toEqual({ f, sparkleKey: false });
    expect(read("release/setup-github.sh")).not.toContain("SPARKLE_ED_KEY");
  });

  test("builds and notarizes, writes the appcast unsigned, and always leaves a draft for the owner to sign and publish", () => {
    expect(named("notarized").run).toContain('release/build.sh "$RUNNER_TEMP/out" --notarize');
    expect(named("appcast").run).toContain('bun release/appcast.ts "$VERSION" "$zip"');
    // The items already published: the channel's feed (SUFeedURL), once it has one.
    expect(named("appcast").run).toContain('feed=$(plutil -extract SUFeedURL raw -o - app/Info.plist)');
    expect(named("The release").run).toContain('flags=(--draft --verify-tag');
    expect(named("The release").run).toContain('[[ "$VERSION" != *-rc.* ]] || flags+=(--prerelease)');
    expect(steps.some((s) => s.uses?.includes("pages"))).toBe(false);
  });

  // Go stage 0 proves the release path for a Go binary without touching the release: last, after the draft, with no
  // token, never failing the run, and off the release's own output folder.
  test("Go stage 0 runs last, after the draft, with no token, and can't fail the run or touch what ships", () => {
    const go = named("Go stage 0") as Step & { "continue-on-error"?: boolean; "timeout-minutes"?: number };
    expect(steps.at(-1)).toBe(go);
    expect(steps.indexOf(go)).toBeGreaterThan(steps.indexOf(named("The release")));
    expect(go["continue-on-error"]).toBe(true);
    expect(go["timeout-minutes"]).toBeLessThanOrEqual(15);
    expect(go.env!.GH_TOKEN).toBe("");
    expect(go.run).toContain('go/stage0-proof.sh "$dir/taskbox" --notarize');
    expect(go.run).not.toContain("RUNNER_TEMP/out");
    expect(go.run).not.toMatch(/\bgh\b/);
  });
});

describe("release-on-merge", () => {
  const w = parse(read(".github/workflows/release-on-merge.yml"));

  test("runs when CI ends on main, or by hand with dry_run on by default, one at a time", () => {
    expect(w.on).toEqual({ workflow_run: { workflows: ["ci"], types: ["completed"], branches: ["main"] }, workflow_dispatch: { inputs: { dry_run: expect.objectContaining({ type: "boolean", default: true }) } } });
    expect(w.concurrency).toEqual({ group: "release", "cancel-in-progress": false });
    expect(parse(read(".github/workflows/ci.yml")).jobs).toBeDefined();
    expect(read(".github/workflows/ci.yml")).toContain("\nname: ci\n");
  });

  test("decides only for a push to main of this repo that passed CI, read-only", () => {
    const d = w.jobs.decide!;
    for (const part of ["github.event.workflow_run.head_branch == 'main'", "github.event.workflow_run.event == 'push'", "github.event.workflow_run.head_repository.full_name == github.repository", "github.event.workflow_run.conclusion == 'success'"]) expect(d.if).toContain(part);
    expect(d.permissions).toEqual({ contents: "read", checks: "read", actions: "read" });
    const gate = d.steps!.find((s) => s.run === "bun release/gate.ts")!;
    expect(gate.env!.RUN_HEAD_SHA).toBe("${{ github.event.workflow_run.head_sha }}");
    expect(gate.env!.DRY_RUN).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}");
  });

  test("only the tag job writes, and only once a tag is decided; the build runs after it, from that tag", () => {
    expect(w.jobs.tag!.permissions).toEqual({ contents: "write" });
    expect(w.jobs.tag!.needs).toBe("decide");
    expect(w.jobs.tag!.if).toBe("needs.decide.outputs.tag != ''");
    expect(w.jobs.tag!.steps!.map((s) => s.uses).filter(Boolean)).toEqual([]);
    expect(w.jobs.tag!.steps![0]!.run).toContain('gh api -X POST "repos/$GH_REPO/git/refs" -f "ref=refs/tags/$TAG" -f "sha=$SHA"');
    expect(w.jobs.release!.needs).toEqual(["decide", "tag"]);
    expect(w.jobs.release!.with).toEqual({ tag: "${{ needs.decide.outputs.tag }}" });
    expect(w.jobs.release!.permissions).toEqual({ contents: "write", "pull-requests": "read" });
    expect(Object.keys(w.jobs)).toEqual(["decide", "tag", "release"]);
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
