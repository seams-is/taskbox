import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Accounts, POOL_USER, validateAccounts } from "../src/access.ts";
import { type BoxPolicy, policyAnswer, policyBlock, policyFor, policyOfAnswer, policyText } from "../src/policy.ts";

const twoPeople: Accounts = { service: "taskbox", agent: "taskbox-agent", people: ["pat", "sam"], ssh: ["pat"] };
const cases: [string, Accounts, string[]?][] = [
  ["two people", twoPeople],
  ["no agent", { service: "taskbox", people: ["pat"], ssh: ["pat"] }],
  ["no people", { service: "taskbox", agent: "taskbox-agent", people: [] }],
  ["service only", { service: "taskbox", people: [] }],
  ["workspaces", { service: "taskbox", agent: "taskbox-agent", people: ["pat"] }, [POOL_USER]],
];

describe("policyFor", () => {
  test("two people, one with SSH: the whole file", () => {
    expect(policyText(policyFor(twoPeople))).toBe(readFileSync(join(import.meta.dir, "fixtures/policy/two-people.json"), "utf8"));
  });

  for (const [n, a, pool] of cases) test(`${n}: every ssh rule has its test, and root, the service and admins are denied`, () => {
    const p = policyFor(a, { admins: ["boss"] }, pool);
    const t = p.sshTests[0]!;
    const users = (action: string) => p.ssh.filter((r) => r.action === action).flatMap((r) => r.users as string[]);
    for (const action of ["accept", "check"]) expect(t[action] ?? []).toEqual(users(action));
    expect(t.deny).toEqual(["root", a.service, ...a.people.filter((n) => !(a.ssh ?? []).includes(n)), "boss"]);
    expect(JSON.stringify(p)).not.toContain("autogroup:nonroot");
    expect(p.ssh.flatMap((r) => r.users as string[])).not.toContain(a.service);
    expect(JSON.parse(policyText(p))).toEqual(p);
  });

  test("accounts.ssh names only people, once each", () => {
    expect(validateAccounts({ service: "taskbox", people: ["pat"], ssh: ["pat"] }).ssh).toEqual(["pat"]);
    for (const bad of [{ people: ["pat"], ssh: ["sam"] }, { people: ["pat"], ssh: ["Pat"] }, { people: [], ssh: null }, { agent: "a", people: [], ssh: ["a"] }, { people: ["pat"], ssh: ["pat", "pat"] }, { people: ["pat"], ssh: "pat" }])
      expect(() => validateAccounts({ service: "taskbox", ...bad })).toThrow();
  });

  test("an admin in a role, or as the pool account, is refused; root isn't listed twice", () => {
    expect(() => policyFor(cases[1]![1], { admins: ["Pat"] })).toThrow();
    expect(() => policyFor(twoPeople, { admins: ["taskbox"] })).toThrow();
    expect(() => policyFor(twoPeople, { admins: ["Taskbox-WS1"] }, [POOL_USER])).toThrow();
    expect(policyFor(twoPeople, { admins: ["root", "boss"] }).sshTests[0]!.deny).toEqual(["root", "taskbox", "sam", "boss"]);
  });

  test("a tag that isn't one is refused", () => {
    expect(() => policyFor(twoPeople, { tag: "autogroup:member" })).toThrow();
  });
});

describe("one block for every paired box", () => {
  const a = validateAccounts({ service: "taskbox", agent: "taskbox-agent", people: [] });
  test("two boxes on one tag are refused: Tailscale would join their rules", () => {
    expect(policyBlock([{ installId: "one", policy: policyFor(a) }, { installId: "two", policy: policyFor(a) }])).toHaveProperty("refused");
  });
  test("an install ID that could break the comment is refused", () => {
    expect(() => policyBlock([{ installId: "x\n}", policy: policyFor(a) }])).toThrow(/install ID/);
  });
});

describe("policy show's answer, joined on the controller", () => {
  const OWNER_LOGIN = "me@example.com";
  const one = validateAccounts({ service: "taskbox", agent: "taskbox-agent", people: ["pat"], ssh: ["pat"] });
  const two = validateAccounts({ service: "ci", agent: "remote", people: [{ user: "sam", tailnet: "sam@example.com" }], ssh: ["sam"], workspaces: { pool: "ws", size: 2 } });
  const ids = ["1".repeat(32), "2".repeat(32)];
  const answers = [policyAnswer(policyFor(one, { owner: OWNER_LOGIN, admins: ["boss"], tag: "tag:taskbox-one" }), ids[0]), policyAnswer(policyFor(two, { owner: OWNER_LOGIN, admins: ["boss"], tag: "tag:taskbox-two" }, ["ws1", "ws2"]), ids[1])];
  test("each answer is its own policy again, with the controller's owner", () => {
    const back = policyOfAnswer(answers[0], ids[0]!, OWNER_LOGIN) as BoxPolicy;
    expect(policyText(back.policy)).toBe(policyText(policyFor(one, { owner: OWNER_LOGIN, admins: ["boss"], tag: "tag:taskbox-one" })));
  });
  test("policyAnswer never answers a placeholder", () => {
    expect(() => policyAnswer(policyFor(one, { admins: ["boss"] }), ids[0])).toThrow(/YOUR_LOGIN or ADMIN/);
    expect(() => policyAnswer(policyFor(one, { owner: OWNER_LOGIN }), ids[0])).toThrow(/YOUR_LOGIN or ADMIN/);
  });
  const b = answers[1]!;
  const rules = b.rules as Record<string, Record<string, unknown>[]>;
  const withRule = (k: string, r: Record<string, unknown>) => ({ ...b, rules: { ...rules, [k]: [...rules[k]!, r] } });
  const refused: [string, unknown, RegExp][] = [
    ["a rule for another box's tag", withRule("ssh", { action: "accept", src: [OWNER_LOGIN], dst: ["tag:taskbox-one"], users: ["remote"] }), /reaches more than tag:taskbox-two/],
    ["a rule for any tag", withRule("grants", { src: [OWNER_LOGIN], dst: ["*"], ip: ["*"] }), /reaches more than/],
    ["root let in", withRule("ssh", { action: "accept", src: [OWNER_LOGIN], dst: ["tag:taskbox-two"], users: ["root"] }), /lets in root or any user/],
    ["any user let in", withRule("ssh", { action: "accept", src: [OWNER_LOGIN], dst: ["tag:taskbox-two"], users: ["*"] }), /lets in root or any user/],
    ["SSH from another tag", withRule("ssh", { action: "accept", src: ["tag:taskbox-one"], dst: ["tag:taskbox-two"], users: ["remote"] }), /comes from more than people/],
    ["SSH from a group", withRule("ssh", { action: "accept", src: ["group:anyone"], dst: ["tag:taskbox-two"], users: ["remote"] }), /comes from more than people/],
    ["a key taskbox doesn't write", withRule("ssh", { action: "accept", src: [OWNER_LOGIN], dst: ["tag:taskbox-two"], users: ["remote"], checkPeriod: "always" }), /a key taskbox doesn't write/],
    ["a test that accepts another box", withRule("tests", { src: OWNER_LOGIN, accept: ["tag:taskbox-one:22"] }), /accepts more than tag:taskbox-two/],
    ["a tag that isn't taskbox's", { ...b, tag: "tag:prod" }, /isn't a taskbox tag/],
    ["a tag owner that isn't the controller's login", { ...b, owners: ["attacker@example.net"] }, /isn't owned by your login/],
    ["a second tag owner", { ...b, owners: [OWNER_LOGIN, "attacker@example.net"] }, /isn't owned by your login/],
    ["a placeholder", withRule("ssh", { action: "accept", src: ["YOUR_LOGIN"], dst: ["tag:taskbox-two"], users: ["remote"] }), /YOUR_LOGIN or ADMIN/],
  ];
  for (const [what, a, line] of refused) test(`refuses ${what}`, () => expect(policyOfAnswer(a, ids[1]!, OWNER_LOGIN)).toMatch(line));
  test("refuses an answer naming another install ID than the one paired", () => {
    expect(typeof policyOfAnswer(b, "f".repeat(32), OWNER_LOGIN)).toBe("string");
  });
});
