// Redaction (secrets.ts, telemetry.md §5): a secret of every shape taskbox might meet is cut out as the log is
// written, again as it is read, and again before a paired Mac gets a line of it; ordinary lines, job ids, times
// and sha256 hashes are left as they are. Every value here is made up.
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentLog, logLines, readLog } from "../src/shell/diagnose.ts";
import { scrub } from "../src/shell/secrets.ts";
import { cli, e2e, twoMacs } from "./e2e-kit.ts";
import { tmp } from "./tmpclean.ts";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const KNOWN = "live-tunnel-value-7Qp2xZ"; // a value the agent holds now: a tunnel token, a job's secret

// Each shape, and the part of it that must never be seen again.
const CORPUS: [string, string, string][] = [
  ["PEM private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakeRSAkeyMaterialLine1\nZmFrZSByc2Ega2V5IGxpbmUgdHdv\n-----END RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEAfakeRSAkeyMaterialLine1"],
  ["PEM EC key, its end cut off", "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIFakeECkeyBytesOnlyForThisTest", "MHcCAQEEIFakeECkeyBytesOnlyForThisTest"],
  ["OpenSSH private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABFakeSSH\n-----END OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABFakeSSH"],
  ["ghp_ token", `token ${"ghp_"}${"A1b2C3d4E5f6".repeat(3)}`, `ghp_${"A1b2C3d4E5f6".repeat(3)}`],
  ["gho_ token", `gho_${"Z9y8X7w6V5u4".repeat(3)}`, `gho_${"Z9y8X7w6V5u4".repeat(3)}`],
  ["ghs_ token", `installation token ghs_${"Qq1Ww2Ee3Rr4".repeat(3)} for 1 h`, `ghs_${"Qq1Ww2Ee3Rr4".repeat(3)}`],
  ["ghr_ token", `ghr_${"Mm5Nn6Bb7Vv8".repeat(3)}`, `ghr_${"Mm5Nn6Bb7Vv8".repeat(3)}`],
  ["ghu_ token", `ghu_${"Pp9Oo0Ii1Uu2".repeat(3)}`, `ghu_${"Pp9Oo0Ii1Uu2".repeat(3)}`],
  ["github_pat_", `github_pat_11ABCDEFG0${"fakePATbody_".repeat(6)}`, `11ABCDEFG0${"fakePATbody_".repeat(6)}`],
  ["JWT", `app jwt eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${b64({ iss: "123456", iat: 1700000000 }).replace(/=+$/, "")}.c2lnbmF0dXJlLWJ5dGVzLWZvci10ZXN0aW5n`, "c2lnbmF0dXJlLWJ5dGVzLWZvci10ZXN0aW5n"],
  ["Cloudflare tunnel token", `cloudflared tunnel run --token ${b64({ a: "0123456789abcdef0123456789abcdef", t: "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", s: "ZmFrZS10dW5uZWwtc2VjcmV0LWJ5dGVz" })}`, b64({ a: "0123456789abcdef0123456789abcdef", t: "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", s: "ZmFrZS10dW5uZWwtc2VjcmV0LWJ5dGVz" }).slice(10, 60)],
  ["runner JIT config", `encoded_jit_config ${b64({ ".runner": "eyJBZ2VudElkIjoxfQ==", ".credentials": "eyJTY2hlbWUiOiJPQXV0aCJ9", ".credentials_rsaparams": "eyJkIjoiZmFrZSJ9" })}`, b64({ ".runner": "eyJBZ2VudElkIjoxfQ==", ".credentials": "eyJTY2hlbWUiOiJPQXV0aCJ9", ".credentials_rsaparams": "eyJkIjoiZmFrZSJ9" }).slice(10, 60)],
  ["runner --jitconfig", "./run.sh --jitconfig Zm9vYmFyYmF6cXV4ZmFrZWppdA", "Zm9vYmFyYmF6cXV4ZmFrZWppdA"],
  ["Authorization: Bearer", "GET /repos -H 'Authorization: Bearer fakeBearerValue.abc-123_XYZ'", "fakeBearerValue.abc-123_XYZ"],
  ["Authorization: token", "Authorization: token fakeTokenSchemeValue42", "fakeTokenSchemeValue42"],
  ["Authorization: Basic", "authorization: Basic dXNlcjpmYWtlcGFzc3dvcmQ=", "dXNlcjpmYWtlcGFzc3dvcmQ="],
  ["Bearer alone", "sent Bearer anotherBearerFake987 to the API", "anotherBearerFake987"],
  ["token=", "url?token=tokFakeValue123&page=2", "tokFakeValue123"],
  ["password=", "PASSWORD=hunter2fake", "hunter2fake"],
  ["secret=", "client_secret=csFakeSecretValue", "csFakeSecretValue"],
  ["key=", "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIfakeK7MDENG", "wJalrXUtnFEMIfakeK7MDENG"],
  ["credential=", "credential=credFake_0099", "credFake_0099"],
  ["JSON \"password\": \"…\"", '{"user":"ci","password":"jsonFakePass!"}', "jsonFakePass!"],
  ["JSON \"api_key\": \"…\"", '{"api_key": "jsonFakeApiKey55"}', "jsonFakeApiKey55"],
  ["URL user:password", "cloning https://ci-bot:urlFakePass77@example.com/org/repo.git", "urlFakePass77"],
  ["a known live value", `the tunnel started with ${KNOWN} as its token`, KNOWN],
];

// Lines that hold no secret, and stay exactly as they are.
const SHA = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const PLAIN = [
  "taskbox 4.1.0 started on box",
  "2026-12-12T09:00:00.000Z job-1a2b3c: its commit is 0123abcd",
  "exec-0123456789abcdef: ran in 12 s",
  `image ghcr.io/cirruslabs/macos-sequoia-base@sha256:${SHA}`,
  `upload ${SHA} 1048576 bytes`,
  "mac-a read this Mac's log",
  "the person key changed: accept it in Taskbox",
  "https://github.com/seams-is/taskbox/releases/tag/v4.1.0",
  "ssh://git@example.com/org/repo.git",
  "the tunnel token was refused, so the service closed",
  "cache-hit=true size=123 took=4s",
  "Authorization failed for box: pair again",
];

describe("the scrub", () => {
  for (const [what, text, core] of CORPUS)
    test(`cuts ${what}`, () => {
      const t = scrub(`before ${text} after`, [KNOWN]);
      expect(t).not.toContain(core);
      expect(t).toStartWith("before ");
    });

  test("leaves ordinary lines, job ids, ISO times and sha256 hashes as they are", () => {
    for (const l of PLAIN) expect(scrub(l, [KNOWN])).toBe(l);
  });

  test("a line scrubbed twice is the same: what's cut is never cut again", () => {
    for (const [, text] of CORPUS) expect(scrub(scrub(text, [KNOWN]), [KNOWN])).toBe(scrub(text, [KNOWN]));
  });
});

describe("the log", () => {
  test("none survives the logger: in its words or its attrs, and each line is still JSON", () => {
    const file = join(tmp("redact-"), "agent.log");
    const log = agentLog(file, () => Date.UTC(2026, 11, 12, 9), { known: () => [KNOWN] });
    for (const [what, text] of CORPUS) log(`${what}: ${text}`, "warn", { detail: text });
    for (const l of PLAIN) log(l);
    const raw = readFileSync(file, "utf8");
    for (const [, , core] of CORPUS) expect(raw).not.toContain(core);
    for (const l of raw.trim().split("\n")) expect(typeof JSON.parse(l).msg).toBe("string");
    for (const l of PLAIN) expect(raw).toContain(JSON.stringify(l).slice(1, -1));
  });

  test("none survives a read of an older version's lines, written before they were cut", () => {
    const file = join(tmp("redact-"), "agent.log");
    for (const [, text] of CORPUS) appendFileSync(file, `2026-12-12T08:00:00.000Z ${text}\n`);
    for (const l of PLAIN) appendFileSync(file, `2026-12-12T08:00:01.000Z ${l}\n`);
    for (const json of [false, true]) {
      const text = logLines(readLog(file, { lines: 1000 }, [KNOWN]).text, json);
      for (const [, , core] of CORPUS) expect(text).not.toContain(core);
      expect(text).toContain(SHA);
    }
  });

  e2e("none reaches a paired Mac: its log as text, as JSON, by time and in a report", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    const file = box.agent.d.paths.log;
    mkdirSync(dirname(file), { recursive: true });
    // An older version's lines, uncut, then the logger's, as runAgent wires it: the values the agent holds cut too.
    for (const [, text] of CORPUS) appendFileSync(file, `${new Date(fm.now() - 60_000).toISOString()} ${text}\n`);
    (box.agent as unknown as { jobSecrets: Map<string, string[]> }).jobSecrets.set("job-1", [KNOWN]);
    expect(box.agent.liveSecrets()).toContain(KNOWN);
    const log = agentLog(file, () => fm.now(), { known: () => box.agent.liveSecrets() });
    for (const [what, text] of CORPUS) log(`${what}: ${text}`, "info", { detail: text });
    log(`pinned ${SHA}`);
    for (const argv of [["log", "box"], ["log", "box", "--json"], ["log", "box", "--since", "1h"], ["report", "box", "--json"]]) {
      here.out.length = 0;
      expect(await cli(fm, here, argv)).toBe(0);
      const text = here.out.join("\n");
      for (const [, , core] of CORPUS) expect([argv.join(" "), text.includes(core)]).toEqual([argv.join(" "), false]);
      expect(text).toContain(SHA);
    }
  }, 30_000);
});
