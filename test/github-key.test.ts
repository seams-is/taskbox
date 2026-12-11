// The GitHub App's private key lives in the login keychain, not in a file: an rc.6 file moves in the first time it is
// read and goes; a keychain that won't say is a failure that passes, never "connect GitHub"; Remove deletes it. The
// keychain is a fake here (memoryKey, a fake item): tests never touch the real one.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keychainKey, proveGithub, readGithub } from "../src/shell/setup/github.ts";
import { lifecycle } from "../src/shell/lifecycle.ts";
import { pathsFor } from "../src/shell/store.ts";
import type { KeychainItem } from "../src/shell/security.ts";
import type { Fact } from "../src/engine/index.ts";
import { say } from "../src/copy/copy.ts";
import { memoryKey } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nnot a real key\n-----END RSA PRIVATE KEY-----\n";
const REC = { org: "an-org", appId: 7, slug: "the-app" };

function support(o: { file?: boolean } = {}): string {
  const dir = tmp("gh-key-");
  mkdirSync(join(dir, "github"), { mode: 0o700 });
  writeFileSync(join(dir, "github", "app.json"), JSON.stringify(REC));
  if (o.file) writeFileSync(join(dir, "github", "app.pem"), PEM, { mode: 0o600 });
  return dir;
}
const pemFile = (dir: string) => join(dir, "github", "app.pem");

describe("the App's key", () => {
  test("an rc.6 key file moves into the keychain at its first read, and the file goes", () => {
    const dir = support({ file: true });
    const key = memoryKey();
    expect(readGithub(dir, key)).toEqual({ rec: REC, pem: PEM });
    expect(key.pem).toBe(PEM);
    expect(existsSync(pemFile(dir))).toBe(false);
    expect(readGithub(dir, key)).toEqual({ rec: REC, pem: PEM });
  });

  test("a keychain that won't keep it: the file stays and is used, and the move is tried again at the next read", () => {
    const dir = support({ file: true });
    const key = memoryKey();
    key.refuse = "the login keychain refused (OSStatus -25308)";
    // A read that fails is no answer, so it says why rather than use the file.
    expect(readGithub(dir, key)).toEqual({ why: say("github.key-unread", { why: key.refuse }) });
    expect(readFileSync(pemFile(dir), "utf8")).toBe(PEM);
    const writeOnly = { ...memoryKey(), write: () => { throw new Error("refused"); } };
    expect(readGithub(dir, writeOnly)).toEqual({ rec: REC, pem: PEM });
    expect(readFileSync(pemFile(dir), "utf8")).toBe(PEM);
    delete key.refuse;
    expect(readGithub(dir, key)).toEqual({ rec: REC, pem: PEM });
    expect(existsSync(pemFile(dir))).toBe(false);
  });

  test("the keychain's key is the one used; a file left beside it goes", () => {
    const dir = support({ file: true });
    const key = memoryKey("the keychain's");
    expect(readGithub(dir, key)).toEqual({ rec: REC, pem: "the keychain's" });
    expect(existsSync(pemFile(dir))).toBe(false);
  });

  test("no record, or no key anywhere: GitHub isn't connected here", () => {
    expect(readGithub(mkdtempSync(join(tmp("gh-key-none-"), "x")), memoryKey(PEM))).toBeUndefined();
    expect(readGithub(support(), memoryKey())).toBeUndefined();
  });

  test("a keychain that can't say now is a failure that passes, not Connect GitHub", async () => {
    const key = memoryKey(PEM);
    key.refuse = "the login keychain refused (OSStatus -25308)";
    const sys = { now: () => 0, sleep: async () => {}, timeout: () => new AbortController().signal, fetch: async () => new Response("", { status: 500 }), key };
    expect(await proveGithub(sys, support())).toEqual({ state: "failed", detail: say("github.key-unread", { why: key.refuse }), blip: true });
  });
});

describe("the keychain item", () => {
  function fakeItem(): KeychainItem & { reads: number; value?: string; refuse?: boolean } {
    const f: KeychainItem & { reads: number; value?: string; refuse?: boolean } = {
      reads: 0,
      read: () => {
        f.reads++;
        if (f.refuse) throw new Error("locked");
        return f.value;
      },
      write: (v) => void (f.value = v),
      forget: () => void delete f.value,
    };
    return f;
  }

  test("is read once, then kept in memory; a write or a forget changes both", () => {
    const item = fakeItem();
    item.value = PEM;
    const key = keychainKey(item);
    expect([key.read(), key.read()]).toEqual([PEM, PEM]);
    expect(item.reads).toBe(1);
    key.write("new");
    expect([key.read(), item.value]).toEqual(["new", "new"]);
    key.forget();
    expect([key.read(), item.value]).toEqual([undefined, undefined]);
    expect(item.reads).toBe(1);
  });

  test("a failed read isn't kept: the next read asks the keychain again", () => {
    const item = fakeItem();
    item.value = PEM;
    item.refuse = true;
    const key = keychainKey(item);
    expect(() => key.read()).toThrow("locked");
    item.refuse = false;
    expect(key.read()).toBe(PEM);
    expect(item.reads).toBe(2);
  });
});

describe("Remove", () => {
  test("deletes the App's key from the keychain before it says it is done", async () => {
    const paths = pathsFor(tmp("gh-key-remove-"));
    mkdirSync(paths.dir, { recursive: true });
    const key = memoryKey(PEM);
    const facts: Fact[] = [];
    await lifecycle({ paths, unregister: async () => undefined, log: () => undefined, notify: () => undefined, githubKey: key }).handle({ do: "run-removal", everything: false }, (f) => facts.push(f));
    expect(key.pem).toBeUndefined();
    expect(facts.at(-1)).toEqual({ type: "removal-done" });
  });

  test("a key the keychain won't delete is logged, with what to do, and Remove goes on", async () => {
    const paths = pathsFor(tmp("gh-key-remove-"));
    mkdirSync(paths.dir, { recursive: true });
    const key = memoryKey(PEM);
    key.refuse = "the login keychain refused (OSStatus -25308)";
    const logs: string[] = [];
    const facts: Fact[] = [];
    await lifecycle({ paths, unregister: async () => undefined, log: (l) => void logs.push(l), notify: () => undefined, githubKey: key }).handle({ do: "run-removal", everything: false }, (f) => facts.push(f));
    expect(logs).toEqual([say("lifecycle.github-key-left", { why: key.refuse })]);
    expect(facts.at(-1)).toEqual({ type: "removal-done" });
  });
});
