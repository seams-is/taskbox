// release/setup-github.sh against a fake gh: every step shows itself, a failure says what to do, a secret goes
// to gh on stdin and nowhere else, and a mistake stops the script before it stores anything. Never the real GitHub.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./tmpclean.ts";

const SCRIPT = join(import.meta.dir, "..", "release", "setup-github.sh");
const P12_BYTES = "p12-bytes-\u0001\u0002";
const SECRET_PASSWORD = "hunter2-the-p12-password";
const P8_TEXT = "-----BEGIN PRIVATE KEY-----\nTOPSECRETKEYBODY\n-----END PRIVATE KEY-----\n";
const PROFILE_BYTES = "profile-bytes";

// The fake gh keeps one file per stored secret (its stdin), logs every call's arguments, and answers by environment:
// FAIL_SECRET=NAME, MISSING_SECRET=NAME, NO_LOGIN=1, HAS_RULESET=1, HAS_MAIN_RULE=1, HAS_TAG_RULE=1 (the old v* rule),
// HAS_TAG_RULESET=1 (release tags, creation limited as before), TAG_RULESET_SET=1 (creation not limited),
// FAIL_API=PATH-substring (a 403), FAIL_422=PATH-substring (a 422 with GitHub's reason in the body, on stdout as gh does).
const FAKE_GH = `#!/bin/bash
echo "gh $*" >> "$FAKE/calls.log"
case "$1" in
  auth) [ -z "\${NO_LOGIN:-}" ] || { echo "gh: you are not logged in (fake)" >&2; exit 1; } ;;
  secret)
    if [ "$2" = list ]; then
      if [[ "$*" == *--env* ]]; then for n in DEVELOPER_ID_P12 DEVELOPER_ID_P12_PASSWORD NOTARY_KEY NOTARY_KEY_ID NOTARY_ISSUER DEVELOPER_ID_PROFILE; do [ "\${MISSING_SECRET:-}" = "$n" ] || echo "$n 2026-12-01"; done
      else echo NAME_SEARCH; fi
      exit 0
    fi
    [ "$2" = set ] || exit 9
    name=$3
    cat > "$FAKE/secrets/$name"
    [ "\${FAIL_SECRET:-}" != "$name" ] || { echo "gh: HTTP 403 (fake)" >&2; exit 1; }
    ;;
  api)
    shift
    all="$*"
    path="" method=GET input=""
    while [ $# -gt 0 ]; do
      case "$1" in -X) method=$2; shift ;; --input) input=$2; shift ;; repos/*|/apps/*) path=$1 ;; esac
      shift
    done
    n=$(ls "$FAKE/bodies" | wc -l | tr -d ' ')
    [ -z "$input" ] || cat > "$FAKE/bodies/$n-$method-\${path//\\//_}"
    if [ -n "\${READ_ERR:-}" ] && [ "$method" = GET ]; then echo "$READ_ERR" >&2; exit 1; fi
    if [ -n "\${FAIL_API:-}" ] && [[ "$path" == *"$FAIL_API"* ]] && [ "$method" != GET ]; then echo "gh: HTTP 403 (fake)" >&2; exit 1; fi
    if [ -n "\${FAIL_422:-}" ] && [[ "$path" == *"$FAIL_422"* ]] && [ "$method" != GET ]; then
      echo '{"message":"Validation Failed","errors":["Invalid property /bypass_actors/1: actor is not valid (fake)"],"status":"422"}'
      echo "gh: Validation Failed (HTTP 422)" >&2; exit 1
    fi
    case "$method $path" in
      "GET repos/seams-is/taskbox/environments/"*/deployment-branch-policies)
        id=""; [[ "$all" == *"(.id)"* ]] && id="1 "
        [ -z "\${HAS_MAIN_RULE:-}" ] || echo "\${id/1/42}branch main"
        [ -z "\${HAS_TAG_RULE:-}" ] || echo "\${id/1/41}tag v*" ;;
      "GET repos/seams-is/taskbox/actions/permissions/workflow") echo "\${TOKEN_PERMS:-read false}" ;;
      "GET repos/seams-is/taskbox/rulesets")
        if [[ "$all" == *'"tag"'* ]]; then [ -z "\${HAS_TAG_RULESET:-}" ] || echo 9; else [ -z "\${HAS_RULESET:-}" ] || echo 7; fi ;;
      "GET repos/seams-is/taskbox/rulesets/9")
        creation='{"type":"creation"},' types="creation,deletion,non_fast_forward,update"
        [ -z "\${TAG_RULESET_SET:-}" ] || { creation="" types="deletion,non_fast_forward,update"; }
        if [[ "$all" == *enforcement* ]]; then echo "active $types"
        else echo '{"id":9,"name":"release tags","target":"tag","enforcement":"active","conditions":{"ref_name":{"exclude":[],"include":["refs/tags/v*"]}},"rules":[{"type":"deletion"},{"type":"non_fast_forward"},'"$creation"'{"type":"update"}],"bypass_actors":[{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}],"current_user_can_bypass":"always"}'; fi ;;
      "GET repos/seams-is/taskbox/rulesets/7")
        if [[ "$all" == *enforcement* ]]; then echo "active deletion,non_fast_forward,pull_request,required_status_checks app,compiled,pr-check,test,typecheck"
        elif [[ "$all" == *--jq\\ .name* ]]; then echo "Main rules"; else echo '{"ref_name":{"include":["refs/heads/main"],"exclude":[]}}'; fi ;;
    esac
    ;;
esac
`;

function run(o: { args?: string[]; env?: Record<string, string>; answers?: (f: { p12: string; p8: string; prof: string }) => string[]; files?: Record<string, string | null> } = {}) {
  const root = tmp("taskbox-setup-gh-");
  const fake = join(root, "fake");
  const bin = join(root, "bin");
  for (const d of [bin, join(fake, "secrets"), join(fake, "bodies")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "gh"), FAKE_GH);
  // The fake bun stands in for release/clone.ts: it logs its arguments and passes unless CLONE_NOT_READY.
  writeFileSync(join(bin, "bun"), `#!/bin/bash\necho "bun $*" >> "$FAKE/calls.log"\n[ -z "\${CLONE_NOT_READY:-}" ] || { echo "  FAILED this clone is on branch x, not main (fake)"; exit 1; }\n`);
  for (const t of ["gh", "bun"]) chmodSync(join(bin, t), 0o755);
  const f = { p12: join(root, "id.p12"), p8: join(root, "AuthKey_X.p8"), prof: join(root, "app.provisionprofile") };
  const contents: Record<string, string | null> = { p12: P12_BYTES, p8: P8_TEXT, prof: PROFILE_BYTES, ...o.files };
  for (const k of ["p12", "p8", "prof"] as const) if (contents[k] !== null) writeFileSync(f[k], contents[k]!);
  const answers = o.answers ? o.answers(f) : [f.p12, SECRET_PASSWORD, f.p8, "KEYID12345", "issuer-uuid-1234", f.prof];
  const r = spawnSync("/bin/bash", [SCRIPT, ...(o.args ?? [])], {
    input: answers.join("\n") + "\n",
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, FAKE: fake, TASKBOX_CLONE_CHECKED: "1", ...o.env },
    timeout: 30_000,
  });
  const secrets = Object.fromEntries(readdirSync(join(fake, "secrets")).map((n) => [n, readFileSync(join(fake, "secrets", n), "utf8")]));
  const calls = existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8") : "";
  const bodies = Object.fromEntries(readdirSync(join(fake, "bodies")).map((n) => [n, readFileSync(join(fake, "bodies", n), "utf8")]));
  return { r, out: r.stdout + r.stderr, secrets, calls, bodies };
}

// The ruleset's required checks (REQUIRED_CHECKS in setup-github.sh) against ci.yml's pull-request jobs: a new job is
// either required or named here as not, so the ruleset never lags CI. A required check is a job's name, which is its id
// while the job sets no name of its own.
describe("main's required checks and ci.yml", () => {
  // Jobs that run on a PR and deliberately don't gate it: timing budgets, the long soak, and the Go port until its
  // engine ships (required then, by setup-github.sh's REQUIRED_CHECKS).
  const NOT_REQUIRED = ["bench", "soak", "go"];
  const root = join(import.meta.dir, "..");
  const required = (/^REQUIRED_CHECKS="([^"]*)"$/m.exec(readFileSync(join(root, "release", "setup-github.sh"), "utf8"))?.[1] ?? "").split(" ").filter(Boolean).sort();
  const ci = Bun.YAML.parse(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8")) as { jobs: Record<string, { name?: string; if?: string }> };
  const onPr = Object.entries(ci.jobs).filter(([, j]) => j.if === undefined || j.if.includes("pull_request"));

  test("the ruleset requires exactly ci.yml's pull-request jobs, less those named as not required", () => {
    const jobs = onPr.map(([id, j]) => ({ id, check: j.name ?? id }));
    expect(required.length).toBeGreaterThan(0);
    expect(jobs.filter((j) => !NOT_REQUIRED.includes(j.id)).map((j) => j.check).sort()).toEqual(required);
  });

  test("every job named as not required is a pull-request job in ci.yml", () => {
    expect(NOT_REQUIRED.filter((id) => !onPr.some(([job]) => job === id))).toEqual([]);
  });
});

describe("release/setup-github.sh", () => {
  test("stores each secret from stdin, shows every step, and never prints or passes a secret as an argument", () => {
    const { r, out, secrets, calls } = run({ args: ["--secrets"] });
    expect(r.status).toBe(0);
    expect(secrets).toEqual({
      DEVELOPER_ID_P12: Buffer.from(P12_BYTES).toString("base64"),
      DEVELOPER_ID_P12_PASSWORD: SECRET_PASSWORD,
      NOTARY_KEY: P8_TEXT,
      NOTARY_KEY_ID: "KEYID12345",
      NOTARY_ISSUER: "issuer-uuid-1234",
      DEVELOPER_ID_PROFILE: Buffer.from(PROFILE_BYTES).toString("base64"),
    });
    for (const n of Object.keys(secrets)) expect(out).toContain(`storing the release secret ${n} ...`);
    for (const s of [SECRET_PASSWORD, "TOPSECRETKEYBODY", Buffer.from(P12_BYTES).toString("base64"), Buffer.from(PROFILE_BYTES).toString("base64")]) {
      expect(out).not.toContain(s);
      expect(calls).not.toContain(s);
    }
    expect(calls).toContain("gh secret set DEVELOPER_ID_P12_PASSWORD --env release --repo seams-is/taskbox");
    for (const step of ["checking gh is logged in", "setting the release environment", "reading the repo's branch ruleset", "creating a branch ruleset for main"]) expect(out).toContain(step);
    expect(out).toContain("Done.");
  });

  test("a new ruleset is made when there is none, and an existing one keeps its name and branches", () => {
    const fresh = run();
    expect(Object.keys(fresh.bodies).some((k) => k.includes("POST-repos_seams-is_taskbox_rulesets"))).toBe(true);
    const kept = run({ env: { HAS_RULESET: "1", HAS_MAIN_RULE: "1" } });
    expect(kept.r.status).toBe(0);
    const put = Object.entries(kept.bodies).find(([k]) => k.includes("PUT-repos_seams-is_taskbox_rulesets_7"));
    const body = JSON.parse(put![1]);
    expect(body.name).toBe("Main rules");
    expect(body.conditions.ref_name.include).toEqual(["refs/heads/main"]);
    expect(kept.out).toContain("takes main already");
    expect(kept.calls).not.toContain("deployment-branch-policies -f");
    expect(kept.calls).not.toContain("-X DELETE");
  });

  test("the release tags ruleset: made when missing, its creation rule removed when there, left alone when set", () => {
    const body = (w: ReturnType<typeof run>, k: string) => JSON.parse(Object.entries(w.bodies).find(([n]) => n.includes(k))![1]);
    const fresh = run();
    expect(fresh.r.status).toBe(0);
    expect(fresh.calls).not.toContain("/apps/");
    const made = Object.entries(fresh.bodies).map(([, b]) => JSON.parse(b)).find((b) => b.target === "tag");
    expect(made).toEqual({
      name: "release tags",
      target: "tag",
      enforcement: "active",
      conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
      rules: [{ type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }],
      bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
    });
    for (const step of ["reading the release tags ruleset ...", "creating the release tags ruleset ...", "set v* tags: anyone who may push makes one; only admins move or delete it"]) expect(fresh.out).toContain(step);

    const limited = run({ env: { HAS_TAG_RULESET: "1" } });
    expect(limited.r.status).toBe(0);
    const put = body(limited, "PUT-repos_seams-is_taskbox_rulesets_9");
    expect(put.rules).toEqual([{ type: "deletion" }, { type: "non_fast_forward" }, { type: "update" }]);
    expect(put.bypass_actors).toEqual([{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }]);
    expect(put.conditions).toEqual({ ref_name: { include: ["refs/tags/v*"], exclude: [] } });
    expect(limited.out).toContain("updating the release tags ruleset 9: removing its creation rule, so release-on-merge.yml can make v* tags ...");

    const set = run({ env: { HAS_TAG_RULESET: "1", TAG_RULESET_SET: "1" } });
    expect(set.r.status).toBe(0);
    expect(set.out).toContain("the release tags ruleset is set already");
    expect(Object.keys(set.bodies).some((k) => k.includes("rulesets_9"))).toBe(false);
  });

  test("the release environment takes main, and the v* tag rule it took before goes", () => {
    const old = run({ env: { HAS_TAG_RULE: "1" } });
    expect(old.r.status).toBe(0);
    expect(old.calls).toContain("gh api -X POST repos/seams-is/taskbox/environments/release/deployment-branch-policies -f name=main -f type=branch");
    expect(old.calls).toContain("gh api -X DELETE repos/seams-is/taskbox/environments/release/deployment-branch-policies/41");
    expect(old.out).toContain("removing the release environment's tag rule v*");
  });

  test("every release secret set already: kept without a question, and only the settings set; one missing: all asked for", () => {
    const all = run({ answers: () => [] });
    expect(all.r.status).toBe(0);
    expect(all.out).toContain("release secrets: all set on 2026-12-01, keeping them (bash release/setup-github.sh --secrets asks for them again)");
    expect(all.out).not.toContain("Path to the .p12");
    expect(all.secrets).toEqual({});
    expect(all.calls).toContain("gh api -X PUT repos/seams-is/taskbox/environments/release");
    expect(all.out).toContain("creating a branch ruleset for main");
    const one = run({ env: { MISSING_SECRET: "NOTARY_ISSUER" } });
    expect(one.r.status).toBe(0);
    expect(one.out).not.toContain("keeping them");
    expect(Object.keys(one.secrets).length).toBe(6);
  });

  test("run alone, it checks the clone first (release/clone.ts), and stops before anything if that fails", () => {
    const ok = run({ env: { TASKBOX_CLONE_CHECKED: "" } });
    expect(ok.r.status).toBe(0);
    expect(ok.calls.split("\n")[0]).toMatch(/^bun \S+\/release\/clone\.ts$/);
    expect(run({ args: ["--check"], env: { TASKBOX_CLONE_CHECKED: "" } }).calls.split("\n")[0]).toMatch(/^bun \S+\/release\/clone\.ts --check$/);
    const stopped = run({ env: { TASKBOX_CLONE_CHECKED: "", CLONE_NOT_READY: "1" } });
    expect(stopped.r.status).toBe(1);
    expect(stopped.out).toContain("not main (fake)");
    expect(stopped.out).not.toContain("STOPPED");
    expect(stopped.calls).not.toContain("gh ");
    expect(stopped.secrets).toEqual({});
  });

  test("gh not logged in says so and what to do, before asking for anything", () => {
    const { r, out, secrets } = run({ env: { NO_LOGIN: "1" } });
    expect(r.status).toBe(1);
    expect(out).toContain("FAILED while checking gh is logged in");
    expect(out).toContain("Run gh auth login");
    expect(out).not.toContain("Path to the .p12");
    expect(secrets).toEqual({});
  });

  test("a missing file, an empty file, an empty secret and an empty ID each stop with a message, and store nothing", () => {
    const cases: { name: string; run: ReturnType<typeof run>; says: string }[] = [
      { name: "missing p12", run: run({ args: ["--secrets"], answers: () => ["/nonexistent/id.p12"] }), says: "there is no file at /nonexistent/id.p12" },
      { name: "empty p8", run: run({ args: ["--secrets"], files: { p8: "" } }), says: "is empty" },
      { name: "empty password", run: run({ args: ["--secrets"], answers: (f) => [f.p12, ""] }), says: "nothing was typed for \"The .p12's password\"" },
      { name: "empty key id", run: run({ args: ["--secrets"], answers: (f) => [f.p12, SECRET_PASSWORD, f.p8, ""] }), says: "nothing was typed for \"Its Key ID\"" },
      { name: "empty issuer", run: run({ args: ["--secrets"], answers: (f) => [f.p12, SECRET_PASSWORD, f.p8, "KEYID12345", ""] }), says: "nothing was typed for \"Its Issuer ID\"" },
      { name: "no answers", run: run({ args: ["--secrets"], answers: () => [] }), says: "no path was typed" },
    ];
    for (const c of cases) {
      expect({ name: c.name, status: c.run.r.status }).toEqual({ name: c.name, status: 1 });
      expect(c.run.out).toContain("FAILED while asking");
      expect(c.run.out).toContain(c.says);
      expect(c.run.secrets).toEqual({});
      expect(c.run.calls).not.toContain("secret set");
    }
  });

  test("a secret GitHub refuses stops the run with what happened and what to do, and later secrets aren't tried", () => {
    const { r, out, secrets } = run({ args: ["--secrets"], env: { FAIL_SECRET: "NOTARY_KEY" } });
    expect(r.status).toBe(1);
    expect(out).toContain("FAILED while storing the release secret NOTARY_KEY");
    expect(out).toContain("HTTP 403");
    expect(out).toContain("then run this again");
    expect(Object.keys(secrets)).not.toContain("NOTARY_ISSUER");
    expect(out).not.toContain("TOPSECRETKEYBODY");
  });

  test("a failed setting is named, with its message and what to do", () => {
    for (const where of ["environments/release", "rulesets"]) {
      const { r, out } = run({ env: { FAIL_API: where } });
      expect({ where, status: r.status }).toEqual({ where, status: 1 });
      expect(out).toContain("FAILED while");
      expect(out).toContain("HTTP 403");
      expect(out).toContain("run this again");
      expect(out).not.toContain("STOPPED while");
    }
  });

  test("a 422 shows GitHub's reason from the body, not only Validation Failed, and says it is a bug to report", () => {
    const { r, out } = run({ env: { HAS_TAG_RULESET: "1", FAIL_422: "rulesets/9" } });
    expect(r.status).toBe(1);
    expect(out).toContain("FAILED while updating the release tags ruleset 9");
    expect(out).toContain("gh: Validation Failed (HTTP 422)");
    expect(out).toContain("GitHub said: Validation Failed; Invalid property /bypass_actors/1: actor is not valid (fake)");
    expect(out).toContain("GitHub refused what this script sent");
    expect(out).not.toContain("STOPPED while");
  });

  test("--check says which GitHub error it was, not always no access", () => {
    const cases: [string, string][] = [
      ["gh: Not Found (HTTP 404)", "not found: that setting doesn't exist or is turned off"],
      ["gh: API rate limit exceeded for user ID 1. (HTTP 403)", "rate-limiting this login"],
      ['This API operation needs the "admin:org" scope. To request it, run:  gh auth refresh -h github.com -s admin:org', "lacks a scope"],
      ["gh: Bad credentials (HTTP 401)", "gh auth login"],
      ["gh: Must have admin rights to Repository. (HTTP 403)", "needs admin rights"],
      ["error connecting to api.github.com", "couldn't reach GitHub"],
    ];
    for (const [err, say] of cases) {
      const { r, out } = run({ args: ["--check"], env: { READ_ERR: err } });
      expect({ err, status: r.status }).toEqual({ err, status: 1 });
      expect({ err, said: out.includes(say) }).toEqual({ err, said: true });
      if (!err.includes("admin rights")) expect(out).not.toContain("needs admin rights");
    }
  });

  test("--check says what the name search is for", () => {
    const { out } = run({ args: ["--check"], env: { HAS_RULESET: "1", HAS_MAIN_RULE: "1" } });
    expect(out).toContain("NAME_SEARCH (private words the PR check blocks from this public repo)");
  });

  test("nothing in the script hides a failure", () => {
    const text = readFileSync(SCRIPT, "utf8");
    expect(text).toContain("set -euo pipefail");
    expect(text).not.toMatch(/2>\s*\/dev\/null/);
    expect(text).not.toMatch(/\|\|\s*true/);
    expect(text).not.toMatch(/\bset -x\b/);
  });
  test("--check reads every name, date and setting, prints no secret and changes nothing", () => {
    const all = run({ args: ["--check"], env: { HAS_RULESET: "1", HAS_MAIN_RULE: "1", HAS_TAG_RULESET: "1", TAG_RULESET_SET: "1" }, answers: () => [] });
    expect(all.out).toContain("GitHub: everything the release run needs is there.");
    expect(all.r.status).toBe(0);
    for (const n of ["DEVELOPER_ID_P12, set 2026-12-01", "DEVELOPER_ID_PROFILE, set 2026-12-01", "NAME_SEARCH", "the release environment takes main only", "workflow tokens read-only", "main: PRs only, app compiled pr-check test typecheck passing", "v* tags: anyone who may push makes one; only admins move or delete it"]) expect(all.out).toContain(n);
    expect(all.secrets).toEqual({});
    expect(all.calls).not.toMatch(/ -X (PUT|POST|DELETE|PATCH) /);
    expect(all.calls).not.toContain("secret set");
  });

  test("--check says each thing missing or different, and what sets it", () => {
    const some = run({ args: ["--check"], env: { MISSING_SECRET: "NOTARY_KEY", TOKEN_PERMS: "write true" }, answers: () => [] });
    expect(some.r.status).toBe(1);
    expect(some.out).toContain("MISSING  NOTARY_KEY in the release environment: bash release/setup-github.sh stores it");
    expect(some.out).toContain("MISSING  read-only workflow tokens");
    expect(some.out).toContain("MISSING  the release environment's main-only rule");
    expect(some.out).toContain("MISSING  main's ruleset (none;");
    expect(some.out).toContain("MISSING  the release tags ruleset (none; want active, update, deletion and non_fast_forward of v* tags limited, creation not)");
    const limited = run({ args: ["--check"], env: { HAS_RULESET: "1", HAS_MAIN_RULE: "1", HAS_TAG_RULESET: "1" }, answers: () => [] });
    expect(limited.r.status).toBe(1);
    expect(limited.out).toContain("MISSING  the release tags ruleset (active creation,deletion,non_fast_forward,update;");
    expect(some.out).toContain("Nothing was changed.");
    expect(some.out).not.toContain("STOPPED");
    expect(some.calls).not.toMatch(/ -X (PUT|POST|DELETE|PATCH) /);
  });

  test("the secrets it stores are the ones --check looks for: one list", () => {
    const listed = /^SECRETS="([^"]+)"$/m.exec(readFileSync(SCRIPT, "utf8"))![1]!.split(" ").sort();
    expect(Object.keys(run({ args: ["--secrets"] }).secrets).sort()).toEqual(listed);
  });
});
