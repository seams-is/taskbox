// release/cancel.ts against a fake GitHub and a fake git: never the real GitHub, the real repo or a Keychain. The world
// is what a release left behind wherever it stopped; each test checks what cancel reads, refuses, undoes, and that
// running it again, after a Ctrl-C at any step, finishes the job.
import { describe, expect, test } from "bun:test";
import { appcast } from "../release/appcast.ts";
import { cancel } from "../release/cancel.ts";
import { RERUN } from "../release/gate.ts";
import type { Run } from "../release/publish.ts";

const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
const no = (stderr: string): Run => ({ code: 1, stdout: "", stderr });
const V = "1.0.0-rc.2";
const T = `v${V}`;
const feedOf = (v: string) => Buffer.from(appcast({ version: v, zip: `Taskbox-v${v}.zip`, edSignature: "A".repeat(86) + "==", length: 9, date: new Date("2026-12-01T00:00:00Z") })).toString("base64");

interface World {
  local?: boolean; // the tag in this clone
  remote?: boolean; // the tag on GitHub
  run?: "in_progress" | "queued" | "completed";
  release?: "draft" | "published";
  lateDraft?: boolean; // the run makes its draft as it ends
  stubborn?: boolean; // the run ends only when force-cancelled
  neverEnds?: boolean; // not even then
  served?: boolean; // the channel serves VERSION
  feedPR?: boolean; // an open feed PR puts VERSION up
  ruleset?: boolean; // GitHub refuses to delete the tag
  dieAt?: string; // the call a Ctrl-C lands on: it never returns, once
  typed?: string;
}

function world(o: World = {}) {
  const s = { ...o, prOpen: !!o.feedPR, cancelled: false, forced: false };
  const calls: string[][] = [];
  const said: string[] = [];
  let died = false;
  const at = (a: string[]) => {
    calls.push(a);
    if (!died && s.dieAt && a.join(" ").startsWith(s.dieAt)) {
      died = true;
      throw new Error("^C");
    }
  };
  const gh = async (a: string[]): Promise<Run> => {
    at(a);
    const j = a.join(" ");
    if (j.startsWith(`api repos/seams-is/taskbox/git/ref/tags/${T}`)) return s.remote ? ok(`${"a".repeat(40)}\n`) : no("gh: Not Found (HTTP 404)");
    if (j.startsWith(`api -X DELETE repos/seams-is/taskbox/git/refs/tags/${T}`)) return s.ruleset ? no("gh: Repository rule violations found\n\nCannot delete this tag (HTTP 422)") : ((s.remote = false), ok());
    // gh's --jq lists only the runs not finished.
    if (j.startsWith("run list --repo seams-is/taskbox --workflow release-on-merge.yml")) return ok(s.run && s.run !== "completed" ? `55\t${s.run}\t\n` : "");
    if (j.startsWith("run cancel 55")) {
      if (s.run === "completed") return no("Cannot cancel a workflow run that is completed. (HTTP 409)");
      if (a.includes("--force")) s.forced = true;
      if (!s.neverEnds && (!s.stubborn || s.forced)) s.cancelled = true;
      return ok();
    }
    if (j.startsWith("run view 55")) {
      if (s.cancelled && s.run !== "completed") {
        s.run = "completed";
        if (s.lateDraft) s.release = "draft";
      }
      return ok(`${s.run}\n`);
    }
    if (j.startsWith(`release view ${T}`)) return s.release ? ok(JSON.stringify({ isDraft: s.release === "draft", assets: [{ name: "a.zip" }, { name: "a.pkg" }, { name: "appcast.xml" }] })) : no("release not found");
    if (j.startsWith(`release delete ${T}`)) return (s.release = undefined), ok();
    if (j.startsWith("api repos/seams-is/releases/contents/site/taskbox/appcast.xml?ref=main")) return ok(feedOf(s.served ? V : "1.0.0-rc.1"));
    if (j.startsWith("api repos/seams-is/releases/contents/site/taskbox/appcast.xml?ref=")) return ok(feedOf(V));
    if (j.startsWith("pr list --repo seams-is/releases")) return ok(JSON.stringify(s.prOpen ? [{ number: 8, url: "https://github.com/seams-is/releases/pull/8", headRefName: "publish/taskbox-1", headRefOid: "f".repeat(40) }] : []));
    if (j.startsWith("pr close 8 --repo seams-is/releases")) return (s.prOpen = false), ok();
    return no(`the fake gh doesn't know ${j}`);
  };
  const git = async (a: string[]): Promise<Run> => {
    at(["git", ...a]);
    if (a[0] === "rev-parse") return s.local ? ok(`${"a".repeat(40)}\n`) : no("");
    if (a[0] === "tag" && a[1] === "-d") return (s.local = false), ok(`Deleted tag '${T}'\n`);
    return no(`the fake git doesn't know ${a.join(" ")}`);
  };
  const d = { gh, git, out: (l: string) => void said.push(l), ask: async () => s.typed ?? "", sleep: async () => {} };
  const changing = (c: string[]) => /^(run cancel|release delete|api -X DELETE|pr close|git tag -d)/.test(c.join(" "));
  const left = () => ({ local: !!s.local, remote: !!s.remote, release: s.release, running: s.run !== undefined && s.run !== "completed", pr: s.prOpen });
  return { d, s, calls, said, changed: () => calls.filter(changing), left };
}
const nothing = { local: false, remote: false, release: undefined, running: false, pr: false };

describe("cancel", () => {
  test("mid-run: says where the release is, lists what it undoes, then stops the run, deletes the draft and both tags", async () => {
    const w = world({ local: true, remote: true, run: "in_progress", release: "draft" });
    expect(await cancel(w.d, V, false)).toBe(0);
    const said = w.said.join("\n");
    expect(said).toContain("  tag: on GitHub at aaaaaaa, in this clone at aaaaaaa");
    expect(said).toContain("  release run: 55 in progress");
    expect(said).toContain("  release: a draft with 3 files");
    expect(said).toContain(`  feed: seams-is/releases doesn't serve ${V}; open feed PRs for it: none`);
    expect(said).toContain("  1. stop the release run 55 (in progress) and wait for it to end");
    expect(said).toContain(`  4. delete the tag ${T} in this clone`);
    expect(w.changed().map((c) => c.slice(0, 2).join(" "))).toEqual(["run cancel", "release delete", "api -X", "git tag"]);
    expect(w.calls).toContainEqual(["api", "-X", "DELETE", `repos/seams-is/taskbox/git/refs/tags/${T}`]);
    expect(w.left()).toEqual(nothing);
    expect(w.said.at(-1)).toBe(`cancelled ${T}: nothing of it is left. The next merge to main tags ${V} again, unless it sets another version. To release it now: ${RERUN}`);
  });

  test("a draft the run makes as it is cancelled is deleted too", async () => {
    const w = world({ remote: true, run: "in_progress", lateDraft: true });
    expect(await cancel(w.d, V, false)).toBe(0);
    expect(w.left()).toEqual(nothing);
  });

  test("a run that ignores cancel is force-cancelled; one that never ends stops it before anything else changes", async () => {
    const w = world({ remote: true, run: "in_progress", stubborn: true });
    expect(await cancel(w.d, V, false)).toBe(0);
    expect(w.calls).toContainEqual(["run", "cancel", "55", "--repo", "seams-is/taskbox", "--force"]);
    expect(w.left()).toEqual(nothing);

    const stuck = world({ remote: true, release: "draft", run: "in_progress", neverEnds: true });
    expect(await cancel(stuck.d, V, false)).toBe(1);
    expect(stuck.said.at(-1)).toBe("failed   the release run 55 hasn't stopped after 3 minutes: see https://github.com/seams-is/taskbox/actions/runs/55. Run this again once it has ended.");
    expect(stuck.changed().every((c) => c[0] === "run")).toBe(true);
  });

  test("a feed PR for it, left open, is closed unmerged", async () => {
    const w = world({ remote: true, release: "draft", feedPR: true });
    expect(await cancel(w.d, V, false)).toBe(0);
    expect(w.calls.find((c) => c[0] === "pr" && c[1] === "close")!.slice(0, 5)).toEqual(["pr", "close", "8", "--repo", "seams-is/releases"]);
    expect(w.left()).toEqual(nothing);
  });

  for (const [o, why] of [
    [{ remote: true, release: "published" }, `${T} is published, so it can't be cancelled`],
    [{ remote: true, release: "draft", served: true }, `${T} is served by seams-is/releases, so it can't be cancelled`],
  ] as [World, string][])
    test(`refuses, changing nothing, when ${why}, and points to rollback`, async () => {
      const w = world(o);
      expect(await cancel(w.d, V, false)).toBe(1);
      expect(w.changed()).toEqual([]);
      expect(w.said.at(-1)).toContain(why);
      expect(w.said.at(-1)).toContain(`bun release/rollback.ts ${V}`);
    });

  test("--dry-run, or anything but Enter, changes nothing", async () => {
    const dry = world({ local: true, remote: true, run: "queued", release: "draft" });
    expect(await cancel(dry.d, V, true)).toBe(0);
    expect(dry.changed()).toEqual([]);
    expect(dry.said.at(-1)).toBe("dry run: nothing was changed");

    const typed = world({ local: true, remote: true, typed: "y" });
    expect(await cancel(typed.d, V, false)).toBe(1);
    expect(typed.changed()).toEqual([]);
    expect(typed.said.at(-1)).toBe("failed   stopped: nothing was changed: only Enter goes on");
  });

  test("nothing left: it says so, and that the version can be tagged", async () => {
    const w = world({ run: "completed" });
    expect(await cancel(w.d, V, false)).toBe(0);
    expect(w.changed()).toEqual([]);
    expect(w.said.at(-1)).toBe(`nothing to cancel: ${T} has no tag, run, draft or feed PR left. To release it: ${RERUN}`);
  });

  test("a tag GitHub won't delete says why and what to do", async () => {
    const w = world({ remote: true, ruleset: true });
    expect(await cancel(w.d, V, false)).toBe(1);
    expect(w.said.at(-1)).toContain("tag ruleset lets only someone who may bypass it (an admin) delete a v* tag");
  });

  // A Ctrl-C on each change: the process ends there. Run again, it finishes the job.
  for (const step of ["run cancel", "run view", `release delete ${T}`, "api -X DELETE", "git tag -d", "pr close"])
    test(`run again after a Ctrl-C at ${step}, it finishes the job`, async () => {
      const w = world({ local: true, remote: true, run: "in_progress", lateDraft: true, feedPR: true, dieAt: step });
      await expect(cancel(w.d, V, false)).rejects.toThrow("^C");
      expect(await cancel(w.d, V, false)).toBe(0);
      expect(w.left()).toEqual(nothing);
    });
});
