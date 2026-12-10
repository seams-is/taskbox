// Making this Mac's device key against a fake sc_auth, ssh-keygen -K and ioreg: a label of its own, other keys
// that share a label, a failed make that leaves no key in the Secure Enclave, and a Mac that's locked.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appPersonKey, deviceLabel, enclaveKey, IOREG, PERSON_ARG, pointHash, SC_AUTH, screenLocked, SSH_KEYGEN } from "../src/shell/keys.ts";
import type { RunResult, Runner } from "../src/shell/run.ts";
import { keyPair } from "./sshsig.ts";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
const exit = (code: number): RunResult => ({ code, stdout: "", stderr: "", timedOut: false, tooBig: false });

const UID = 501;
// ioreg's root entry: a long line, then the console sessions, another user's (unlocked, with a brace in its
// name) and this user's.
const sessions = (locked: boolean) => `+-o Root  <class IORegistryEntry, id 0x100000100, retain 29>
    {
      "IOKitDiagnostics" = {"Classes"={"IOService"=1}}
      "IOConsoleUsers" = ({"kCGSSessionUserIDKey"=502,"kCGSessionLongUserNameKey"="A } {\\" B","CGSSessionScreenIsLocked"=No},{"kCGSSessionOnConsoleKey"=Yes,${locked ? '"CGSSessionScreenIsLocked"=Yes,' : ""}"kCGSSessionUserIDKey"=${UID}})
    }
`;

// The Secure Enclave's identities, and sc_auth, ssh-keygen -K and ioreg over them as Apple's do: -K writes a
// file per label and, asked to write over one, reads its answer from stdin; and a key made while the Mac is
// locked isn't published to the keychain, so -K never lists it, though sc_auth does.
function enclave(o: { keygen?: number; locked?: boolean } = {}) {
  const ids: { hash: string; label: string; key: string; hidden: boolean }[] = [];
  const state = { locked: o.locked ?? false, lockOnMake: false };
  const add = (label: string) => {
    const key = keyPair().key;
    ids.push({ hash: pointHash(key), label, key, hidden: state.locked });
  };
  const run: Runner = async (argv, opts) => {
    if (argv[0] === IOREG) {
      if (opts.onLine) for (const l of sessions(state.locked).split("\n")) opts.onLine(l);
      return ok();
    }
    if (argv[0] === SC_AUTH && argv[1] === "list-ctk-identities") return ok(`Key Type Public Key Hash Prot Label\n${ids.map((i) => `p-256-ne ${i.hash} none ${i.label} ${i.label}`).join("\n")}\n`);
    if (argv[0] === SC_AUTH && argv[1] === "create-ctk-identity") {
      if (state.lockOnMake) state.locked = true;
      return add(argv[3]!), ok();
    }
    if (argv[0] === SC_AUTH && argv[1] === "delete-ctk-identity") {
      const at = ids.findIndex((i) => i.hash === argv[3]);
      return at < 0 ? exit(1) : (ids.splice(at, 1), ok());
    }
    if (argv[0] === SSH_KEYGEN && argv.includes("-K")) {
      if (o.keygen) return exit(o.keygen);
      const answers = new TextDecoder().decode(opts.stdin ?? new Uint8Array()).split("\n");
      for (const i of ids.filter((x) => !x.hidden)) {
        const f = join(opts.cwd!, `id_ecdsa_sk_rk_${i.label}`);
        if (existsSync(f) && answers.shift() !== "y") return exit(255);
        writeFileSync(f, "handle\n");
        writeFileSync(`${f}.pub`, `${i.key} \n`);
      }
      return ok();
    }
    throw new Error(`ran ${argv.join(" ")}`);
  };
  return { ids, add, run, state };
}

// A clock whose sleeps run then() and count, and a log that keeps its lines.
function waits(then = () => {}) {
  const lines: string[] = [];
  const o = { uid: UID, slept: 0, clock: { sleep: async () => (o.slept++, then()) }, log: (l: string) => void lines.push(l) };
  return { o, lines };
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
    const key = await enclaveKey(e.run, dir, waits().o);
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
    const key = await enclaveKey(e.run, dir, waits().o);
    expect(key).toEqual({ why: "ssh-keygen couldn't read the new key (exit 255)" });
    expect(e.ids.map((i) => i.hash)).toEqual(before);
    expect(existsSync(join(dir, "made"))).toBe(false);
    expect(existsSync(join(dir, "device.pub"))).toBe(false);
  });

  test("a key it can't delete is named, with the command that deletes it", async () => {
    const e = enclave({ keygen: 1 });
    const run: Runner = (argv, o) => (argv[1] === "delete-ctk-identity" ? Promise.resolve(exit(1)) : e.run(argv, o));
    const key = await enclaveKey(run, join(mkdtempSync(join(tmpdir(), "keys-")), "key"), waits().o);
    expect(key).toEqual({ why: `ssh-keygen couldn't read the new key (exit 1); sc_auth couldn't delete the key it made: sc_auth delete-ctk-identity -h ${e.ids[0]!.hash} deletes it` });
  });

  test("a locked Mac: no key is made until it's unlocked, and it's said once", async () => {
    const e = enclave({ locked: true });
    const w = waits(() => {
      if (w.o.slept === 3) e.state.locked = false;
    });
    const dir = join(mkdtempSync(join(tmpdir(), "keys-")), "key");
    const key = await enclaveKey((argv, opts) => {
      if (argv[1] === "create-ctk-identity") expect(e.state.locked).toBe(false);
      return e.run(argv, opts);
    }, dir, w.o);
    if ("why" in key) throw new Error(key.why);
    expect(w.o.slept).toBe(3);
    expect(w.lines).toEqual(["this Mac is locked, and its key can only be made while it's unlocked: taskbox starts when it's unlocked"]);
    expect(e.ids).toHaveLength(1);
    expect(key.key).toBe(e.ids[0]!.key);
  });

  test("locked while making: that key is deleted, and the next, made once it's unlocked, is kept", async () => {
    const e = enclave();
    e.state.lockOnMake = true;
    const w = waits(() => {
      e.state.lockOnMake = false;
      e.state.locked = false;
    });
    const dir = join(mkdtempSync(join(tmpdir(), "keys-")), "key");
    const key = await enclaveKey(e.run, dir, w.o);
    if ("why" in key) throw new Error(key.why);
    expect(w.o.slept).toBe(1);
    expect(e.ids).toHaveLength(1);
    expect(e.ids[0]!.hidden).toBe(false);
    expect(key.key).toBe(e.ids[0]!.key);
    expect(readFileSync(join(dir, "made"), "utf8")).toBe(`${e.ids[0]!.hash}\n`);
  });

  test("an unlocked Mac whose new key ssh-keygen can't list is a bug, not a wait", async () => {
    const e = enclave();
    const w = waits();
    const run: Runner = (argv, o) => (argv[1] === "create-ctk-identity" ? (e.add(argv[3]!), e.ids.at(-1)!.hidden = true, Promise.resolve(ok())) : e.run(argv, o));
    const key = await enclaveKey(run, join(mkdtempSync(join(tmpdir(), "keys-")), "key"), w.o);
    expect(key).toEqual({ why: "ssh-keygen didn't list the new key" });
    expect(e.ids).toHaveLength(0);
    expect(w.o.slept).toBe(0);
  });

  test("the screen lock is read from this user's console session only", () => {
    const line = (locked: boolean) => sessions(locked).split("\n").find((l) => l.includes("IOConsoleUsers"))!;
    expect(screenLocked(line(true), UID)).toBe(true);
    expect(screenLocked(line(false), UID)).toBe(false);
    expect(screenLocked(line(true), 502)).toBe(false);
    expect(screenLocked(line(true), 50)).toBe(false);
    expect(screenLocked("", UID)).toBe(false);
  });
});

describe("this Mac's person key", () => {
  test("is the line the app prints, asked with HOME alone; changed when the app says so; anything else is no key", async () => {
    const { key } = keyPair({ app: "ssh:taskbox-person" });
    const asked: { argv: string[]; env: unknown }[] = [];
    const answer = (r: RunResult | Error): Runner => async (argv, o) => {
      asked.push({ argv, env: o.env });
      if (r instanceof Error) throw r;
      return r;
    };
    const app = "/Applications/Taskbox.app";
    expect(await appPersonKey(answer(ok(`${key}\n`)), app, "/Users/a")).toEqual({ key });
    expect(asked[0]).toEqual({ argv: [`${app}/Contents/MacOS/Taskbox`, PERSON_ARG], env: { HOME: "/Users/a" } });
    expect(await appPersonKey(answer(ok(`changed ${key}\n`)), app, "/Users/a")).toEqual({ key, changed: true });
    for (const r of [exit(1), ok("ssh-ed25519 AAAA"), ok("changed"), ok(""), new Error("no such file")]) expect(await appPersonKey(answer(r), app, "/Users/a")).toBeUndefined();
  });

  test("the second line says what became of the key from before rc.6: signed, due, or lost", async () => {
    const key = `sk-ecdsa-sha2-nistp256@openssh.com ${keyPair().blob.toString("base64")}`;
    const old = `sk-ecdsa-sha2-nistp256@openssh.com ${keyPair().blob.toString("base64")}`;
    const sig = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
    const run = (stdout: string): Runner => async () => ok(stdout);
    const app = "/Applications/Taskbox.app";
    expect(await appPersonKey(run(`${key}\nhandover ${old} ${Buffer.from(sig).toString("base64")}\n`), app, "/Users/a")).toEqual({ key, handover: { state: "made", old, sig } });
    expect(await appPersonKey(run(`${key}\nhandover-due\n`), app, "/Users/a")).toEqual({ key, handover: { state: "due" } });
    expect(await appPersonKey(run(`changed ${key}\nhandover-lost\n`), app, "/Users/a")).toEqual({ key, changed: true, handover: { state: "lost" } });
    // A statement that can't be read can't be sent: lost, never trusted.
    for (const bad of [`handover ${old}`, `handover ssh-ed25519 AAAA ${Buffer.from(sig).toString("base64")}`, `handover ${old} ${Buffer.from("not a signature").toString("base64")}`])
      expect((await appPersonKey(run(`${key}\n${bad}\n`), app, "/Users/a"))?.handover).toEqual({ state: "lost" });
    expect(await appPersonKey(run(`${key}\nsomething else\n`), app, "/Users/a")).toEqual({ key });
  });
});
