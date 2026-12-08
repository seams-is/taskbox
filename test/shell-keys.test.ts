// Making this Mac's device key against a fake sc_auth and ssh-keygen -K: a label of its own, other keys that
// share a label, and a failed make that leaves no key in the Secure Enclave.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceLabel, enclaveKey, pointHash, SC_AUTH, SSH_KEYGEN } from "../src/shell/keys.ts";
import type { RunResult, Runner } from "../src/shell/run.ts";
import { keyPair } from "./sshsig.ts";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
const exit = (code: number): RunResult => ({ code, stdout: "", stderr: "", timedOut: false, tooBig: false });

// The Secure Enclave's identities, and sc_auth and ssh-keygen -K over them as Apple's do: -K writes a file per
// label and, asked to write over one, reads its answer from stdin.
function enclave(o: { keygen?: number } = {}) {
  const ids: { hash: string; label: string; key: string }[] = [];
  const add = (label: string) => {
    const key = keyPair().key;
    ids.push({ hash: pointHash(key), label, key });
  };
  const run: Runner = async (argv, opts) => {
    if (argv[0] === SC_AUTH && argv[1] === "list-ctk-identities") return ok(`Key Type Public Key Hash Prot Label\n${ids.map((i) => `p-256-ne ${i.hash} none ${i.label} ${i.label}`).join("\n")}\n`);
    if (argv[0] === SC_AUTH && argv[1] === "create-ctk-identity") return add(argv[3]!), ok();
    if (argv[0] === SC_AUTH && argv[1] === "delete-ctk-identity") {
      const at = ids.findIndex((i) => i.hash === argv[3]);
      return at < 0 ? exit(1) : (ids.splice(at, 1), ok());
    }
    if (argv[0] === SSH_KEYGEN && argv.includes("-K")) {
      if (o.keygen) return exit(o.keygen);
      const answers = new TextDecoder().decode(opts.stdin ?? new Uint8Array()).split("\n");
      for (const i of ids) {
        const f = join(opts.cwd!, `id_ecdsa_sk_rk_${i.label}`);
        if (existsSync(f) && answers.shift() !== "y") return exit(255);
        writeFileSync(f, "handle\n");
        writeFileSync(`${f}.pub`, `${i.key} \n`);
      }
      return ok();
    }
    throw new Error(`ran ${argv.join(" ")}`);
  };
  return { ids, add, run };
}

describe("this Mac's device key", () => {
  test("a label of its own: taskbox-device and a random tag", () => {
    const a = deviceLabel();
    expect(a).toMatch(/^taskbox-device-[0-9a-f]{8}$/);
    expect(deviceLabel()).not.toBe(a);
  });

  test("made beside other keys that share a label, as two taskbox-device keys did", async () => {
    const e = enclave();
    e.add("taskbox-device");
    e.add("taskbox-device");
    const dir = join(mkdtempSync(join(tmpdir(), "keys-")), "key");
    const key = await enclaveKey(e.run, dir);
    if ("why" in key) throw new Error(key.why);
    expect(e.ids).toHaveLength(3);
    const made = e.ids[2]!;
    expect(made.label).toMatch(/^taskbox-device-[0-9a-f]{8}$/);
    expect(key.key).toBe(made.key);
    expect(readFileSync(join(dir, "made"), "utf8")).toBe(`${made.hash}\n`);
    expect(existsSync(join(dir, "device"))).toBe(true);
  });

  test("a make that fails deletes the key it made, and only that one", async () => {
    const e = enclave({ keygen: 255 });
    e.add("taskbox-device");
    const before = e.ids.map((i) => i.hash);
    const dir = join(mkdtempSync(join(tmpdir(), "keys-")), "key");
    const key = await enclaveKey(e.run, dir);
    expect(key).toEqual({ why: "ssh-keygen couldn't read the new key (exit 255)" });
    expect(e.ids.map((i) => i.hash)).toEqual(before);
    expect(existsSync(join(dir, "made"))).toBe(false);
    expect(existsSync(join(dir, "device.pub"))).toBe(false);
  });

  test("a key it can't delete is named, with the command that deletes it", async () => {
    const e = enclave({ keygen: 1 });
    const run: Runner = (argv, o) => (argv[1] === "delete-ctk-identity" ? Promise.resolve(exit(1)) : e.run(argv, o));
    const key = await enclaveKey(run, join(mkdtempSync(join(tmpdir(), "keys-")), "key"));
    expect(key).toEqual({ why: `ssh-keygen couldn't read the new key (exit 1); sc_auth couldn't delete the key it made: sc_auth delete-ctk-identity -h ${e.ids[0]!.hash} deletes it` });
  });
});
