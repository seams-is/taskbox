// Redaction (secrets.ts, telemetry.md §5): a secret of every shape Workshop might meet is cut out as the log is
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

// Each shape, and the part of it that must never be seen again. Every value is put together from parts as the
// test runs, so no whole key, token or runner config is ever in the source or its history (the PR check's gitleaks).
const j = (...parts: string[]) => parts.join("");
const pem = (kind: string) => [j("-----BEGIN ", kind, "PRI", "VATE KEY-----"), j("-----END ", kind, "PRI", "VATE KEY-----")] as const;
const [RSA_BEGIN, RSA_END] = pem("RSA ");
const [EC_BEGIN] = pem("EC ");
const [SSH_BEGIN, SSH_END] = pem("OPENSSH ");
const RSA_BODY = j("MIIEowIBAAKCAQEA", "fakeRSAkeyMaterialLine1");
const EC_BODY = j("MHcCAQEEI", "FakeECkeyBytesOnlyForThisTest");
const SSH_BODY = j(Buffer.from("openssh-key-v1").toString("base64"), "FakeSSH");
const gh = (kind: string, body: string) => j("gh", kind, "_", body.repeat(3));
const PAT = j("11ABCDEFG0", "fakePATbody_".repeat(6));
const JWT_SIG = Buffer.from(j("signature-bytes-", "for-testing")).toString("base64url");
const JWT = [b64({ alg: "RS256", typ: "JWT" }), b64({ iss: "123456", iat: 1700000000 }), JWT_SIG].map((p) => p.replace(/=+$/, "")).join(".");
const TUNNEL = b64({ a: "0123456789abcdef".repeat(2), t: "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", s: Buffer.from(j("fake-tunnel-", "secret-bytes")).toString("base64") });
const JIT = b64({ [j(".run", "ner")]: b64({ AgentId: 1 }), [j(".cred", "entials")]: b64({ Scheme: "OAuth" }), [j(".cred", "entials_rsaparams")]: b64({ d: "fake" }) });
const JIT_FLAG = Buffer.from(j("foobarbazqux", "fakejit")).toString("base64").replace(/=+$/, "");
const BASIC = Buffer.from(j("user:", "fakepassword")).toString("base64");
const CORPUS: [string, string, string][] = [
  ["PEM private key", j(RSA_BEGIN, "\n", RSA_BODY, "\n", Buffer.from("fake rsa key line two").toString("base64"), "\n", RSA_END), RSA_BODY],
  ["PEM EC key, its end cut off", j(EC_BEGIN, "\n", EC_BODY), EC_BODY],
  ["OpenSSH private key", j(SSH_BEGIN, "\n", SSH_BODY, "\n", SSH_END), SSH_BODY],
  ["ghp_ token", j("token ", gh("p", "A1b2C3d4E5f6")), gh("p", "A1b2C3d4E5f6")],
  ["gho_ token", gh("o", "Z9y8X7w6V5u4"), gh("o", "Z9y8X7w6V5u4")],
  ["ghs_ token", j("installation token ", gh("s", "Qq1Ww2Ee3Rr4"), " for 1 h"), gh("s", "Qq1Ww2Ee3Rr4")],
  ["ghr_ token", gh("r", "Mm5Nn6Bb7Vv8"), gh("r", "Mm5Nn6Bb7Vv8")],
  ["ghu_ token", gh("u", "Pp9Oo0Ii1Uu2"), gh("u", "Pp9Oo0Ii1Uu2")],
  ["github_pat_", j("github", "_pat_", PAT), PAT],
  ["JWT", j("app jwt ", JWT), JWT_SIG],
  ["Cloudflare tunnel token", j("cloudflared tunnel run --token ", TUNNEL), TUNNEL.slice(10, 60)],
  ["runner JIT config", j("encoded_jit_", "config ", JIT), JIT.slice(10, 60)],
  ["runner --jitconfig", j("./run.sh --jit", "config ", JIT_FLAG), JIT_FLAG],
  ["Authorization: Bearer", j("GET /repos -H 'Author", "ization: Bea", "rer ", "fakeBearerValue.abc-123_XYZ'"), "fakeBearerValue.abc-123_XYZ"],
  ["Authorization: token", j("Author", "ization: tok", "en ", "fakeTokenSchemeValue42"), "fakeTokenSchemeValue42"],
  ["Authorization: Basic", j("author", "ization: Ba", "sic ", BASIC), BASIC],
  ["Bearer alone", j("sent Bea", "rer ", "anotherBearerFake987 to the API"), "anotherBearerFake987"],
  ["token=", j("url?tok", "en=", "tokFakeValue123&page=2"), "tokFakeValue123"],
  ["password=", j("PASS", "WORD=", "hunter2fake"), "hunter2fake"],
  ["secret=", j("client_sec", "ret=", "csFakeSecretValue"), "csFakeSecretValue"],
  ["key=", j("AWS_SECRET_ACC", "ESS_KEY=", "wJalrXUtnFEMI", "fakeK7MDENG"), j("wJalrXUtnFEMI", "fakeK7MDENG")],
  ["credential=", j("creden", "tial=", "credFake_0099"), "credFake_0099"],
  ["JSON \"password\": \"…\"", j('{"user":"ci","pass', 'word":"', 'jsonFakePass!"}'), "jsonFakePass!"],
  ["JSON \"api_key\": \"…\"", j('{"api', '_key": "', 'jsonFakeApiKey55"}'), "jsonFakeApiKey55"],
  ["URL user:password", j("cloning https://ci-bot:", "urlFakePass77", "@", "example.com/org/repo.git"), "urlFakePass77"],
  ["a known live value", `the tunnel started with ${KNOWN} as its token`, KNOWN],
];

// Lines that hold no secret, and stay exactly as they are.
const SHA = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const PLAIN = [
  "Workshop 4.1.0 started on box",
  "2026-12-12T09:00:00.000Z job-1a2b3c: its commit is 0123abcd",
  "exec-0123456789abcdef: ran in 12 s",
  `image ghcr.io/cirruslabs/macos-sequoia-base@sha256:${SHA}`,
  `upload ${SHA} 1048576 bytes`,
  "mac-a read this Mac's log",
  "the person key changed: accept it in Workshop",
  "https://github.com/seams-is/workshop/releases/tag/v4.1.0",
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
