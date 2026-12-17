// Making this Mac's device key against a fake sc_auth, ssh-keygen -K and ioreg: a label of its own, other keys
// that share a label, a failed make that leaves no key in the Secure Enclave, and a Mac that's locked.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appPersonKey, deviceLabel, enclaveKey, verify, IOREG, PEER_NS, PERSON_ARG, PERSON_EVERY_MS, PersonReader, pointHash, SC_AUTH, screenLocked, SSH_KEYGEN } from "../src/shell/keys.ts";
import { CODESIGN, RELEASE_REQUIREMENT, TEAM } from "../src/shell/update/app.ts";
import type { RunResult, Runner } from "../src/shell/run.ts";
import { keyPair, sshsig } from "./sshsig.ts";
import { tmp } from "./tmpclean.ts";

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
  const ids: { hash: string; label: string; key: string; hidden: boolean; pair: ReturnType<typeof keyPair> }[] = [];
  const state = { locked: o.locked ?? false, lockOnMake: false };
  const add = (label: string) => {
    const pair = keyPair();
    ids.push({ hash: pointHash(pair.key), label, key: pair.key, hidden: state.locked, pair });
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
    const dir = join(tmp("keys-"), "key");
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
    const dir = join(tmp("keys-"), "key");
    const key = await enclaveKey(e.run, dir, waits().o);
    expect(key).toEqual({ why: "ssh-keygen couldn't read the new key (exit 255)" });
    expect(e.ids.map((i) => i.hash)).toEqual(before);
    expect(existsSync(join(dir, "made"))).toBe(false);
    expect(existsSync(join(dir, "device.pub"))).toBe(false);
  });

  test("a key it can't delete is named, with the command that deletes it", async () => {
    const e = enclave({ keygen: 1 });
    const run: Runner = (argv, o) => (argv[1] === "delete-ctk-identity" ? Promise.resolve(exit(1)) : e.run(argv, o));
    const key = await enclaveKey(run, join(tmp("keys-"), "key"), waits().o);
    expect(key).toEqual({ why: `ssh-keygen couldn't read the new key (exit 1); sc_auth couldn't delete the key it made: sc_auth delete-ctk-identity -h ${e.ids[0]!.hash} deletes it` });
  });

  test("a locked Mac: no key is made until it's unlocked, and it's said once", async () => {
    const e = enclave({ locked: true });
    const w = waits(() => {
      if (w.o.slept === 3) e.state.locked = false;
    });
    const dir = join(tmp("keys-"), "key");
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
    const dir = join(tmp("keys-"), "key");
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
    const key = await enclaveKey(run, join(tmp("keys-"), "key"), w.o);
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

// Signing with the device key, against a fake ssh-keygen -Y sign that signs with the made key's test pair:
// answers says what each sign gives back (a good signature unless it says otherwise).
type Answer = "good" | "bad" | "garbled" | RunResult;
async function signer(answers: Answer[] = []) {
  const e = enclave();
  const w = waits();
  const seen = { at: 0, most: 0, runs: 0 };
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== SSH_KEYGEN || argv[1] !== "-Y") return e.run(argv, opts);
    expect(argv).toEqual([SSH_KEYGEN, "-Y", "sign", "-n", PEER_NS, "-f", expect.stringMatching(/\/device$/)]);
    seen.runs++;
    seen.most = Math.max(seen.most, ++seen.at);
    for (let i = 0; i < 5; i++) await Promise.resolve(); // a sign that takes a while: others asked meanwhile would overlap it
    seen.at--;
    const a = answers.shift() ?? "good";
    if (typeof a === "object") return a;
    if (a === "garbled") return ok("-----BEGIN SSH SIGNATURE-----\n");
    const pair = e.ids[0]!.pair;
    const signedOver = a === "bad" ? new TextEncoder().encode("another message") : opts.stdin!;
    return ok(sshsig(pair, signedOver, { namespace: PEER_NS, flags: 0 }));
  };
  const key = await enclaveKey(run, join(tmp("keys-"), "key"), w.o);
  if ("why" in key) throw new Error(key.why);
  return { key, seen, lines: w.lines };
}

describe("signing with this Mac's device key", () => {
  test("signs run one at a time, however many are asked for at once, and each checks", async () => {
    const s = await signer();
    const msgs = Array.from({ length: 6 }, (_, i) => `{"n":${i}}`);
    const sigs = await Promise.all(msgs.map((m) => s.key.sign(m)));
    expect(s.seen.most).toBe(1);
    sigs.forEach((sig, i) => expect(verify(s.key.key, msgs[i]!, sig)).toBe(true));
  });

  test("exit 0 with a signature that doesn't check is signed again, and the log says what came back", async () => {
    const s = await signer(["bad"]);
    const sig = await s.key.sign("hello");
    expect(verify(s.key.key, "hello", sig)).toBe(true);
    expect(s.seen.runs).toBe(2);
    expect(s.lines).toEqual(["this Mac's key didn't sign (ssh-keygen exit 0, but the signature didn't check: flags 0, counter 1), so it signed again"]);
  });

  test("an exit 255 is signed again too", async () => {
    const s = await signer([{ code: 255, stdout: "", stderr: "Signing data on standard input\nSign failed with error: busy\nSigning (stdin) failed: invalid format\n", timedOut: false, tooBig: false }]);
    expect(verify(s.key.key, "hi", await s.key.sign("hi"))).toBe(true);
    expect(s.lines).toEqual(["this Mac's key didn't sign (ssh-keygen exit 255: Sign failed with error: busy / Signing (stdin) failed: invalid format), so it signed again"]);
  });

  test("two failures in a row are a bug that says what came back, and the next sign still goes", async () => {
    const s = await signer(["bad", "garbled"]);
    await expect(s.key.sign("x")).rejects.toThrow("this Mac's key didn't sign (ssh-keygen exit 0, but its 30 characters weren't a signature): a bug to report");
    expect(verify(s.key.key, "y", await s.key.sign("y"))).toBe(true);
  });

  test("a sign that timed out isn't tried again", async () => {
    const s = await signer([{ code: null, stdout: "", stderr: "", timedOut: true, tooBig: false }]);
    await expect(s.key.sign("x")).rejects.toThrow("this Mac's key didn't sign (ssh-keygen gave no signature within 20 s)");
    expect(s.seen.runs).toBe(1);
  });
});

const STAND_IN = { trust: "stand-in" as const };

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
    expect(await appPersonKey(answer(ok(`${key}\n`)), app, "/Users/a", STAND_IN)).toEqual({ key });
    expect(asked[0]).toEqual({ argv: [`${app}/Contents/MacOS/Taskbox`, PERSON_ARG], env: { HOME: "/Users/a" } });
    expect(await appPersonKey(answer(ok(`changed ${key}\n`)), app, "/Users/a", STAND_IN)).toEqual({ key, changed: true });
    for (const r of [exit(1), ok("ssh-ed25519 AAAA"), ok("changed"), ok(""), new Error("no such file")]) expect(await appPersonKey(answer(r), app, "/Users/a", STAND_IN)).toBeUndefined();
  });

  test("the second line says what became of the key from before rc.6: signed, due, or lost", async () => {
    const key = `sk-ecdsa-sha2-nistp256@openssh.com ${keyPair().blob.toString("base64")}`;
    const old = `sk-ecdsa-sha2-nistp256@openssh.com ${keyPair().blob.toString("base64")}`;
    const sig = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
    const run = (stdout: string): Runner => async () => ok(stdout);
    const app = "/Applications/Taskbox.app";
    expect(await appPersonKey(run(`${key}\nhandover ${old} ${Buffer.from(sig).toString("base64")}\n`), app, "/Users/a", STAND_IN)).toEqual({ key, handover: { state: "made", old, sig } });
    expect(await appPersonKey(run(`${key}\nhandover-due\n`), app, "/Users/a", STAND_IN)).toEqual({ key, handover: { state: "due" } });
    expect(await appPersonKey(run(`changed ${key}\nhandover-lost\n`), app, "/Users/a", STAND_IN)).toEqual({ key, changed: true, handover: { state: "lost" } });
    // A statement that can't be read can't be sent: lost, never trusted.
    for (const bad of [`handover ${old}`, `handover ssh-ed25519 AAAA ${Buffer.from(sig).toString("base64")}`, `handover ${old} ${Buffer.from("not a signature").toString("base64")}`])
      expect((await appPersonKey(run(`${key}\n${bad}\n`), app, "/Users/a", STAND_IN))?.handover).toEqual({ state: "lost" });
    expect(await appPersonKey(run(`${key}\nsomething else\n`), app, "/Users/a", STAND_IN)).toEqual({ key });
  });
});

describe("the app the person key is taken from", () => {
  const { key } = keyPair({ app: "ssh:taskbox-person" });
  const app = "/Applications/Taskbox.app";
  // codesign as Apple's: exit 0 for an app that meets the requirement, 3 (and its words) for one that doesn't.
  const mac = (signed: boolean) => {
    const asked: string[][] = [];
    const run: Runner = async (argv) => {
      asked.push(argv);
      if (argv[0] === CODESIGN) return signed ? ok() : { ...exit(3), stderr: `${app}: valid on disk\n${app}: does not satisfy its designated Requirement\n` };
      return ok(`${key}\n`);
    };
    return { run, asked };
  };

  test("a release runs the app only once codesign says it is Taskbox, a Developer ID app of taskbox's team", async () => {
    const m = mac(true);
    expect(await appPersonKey(m.run, app, "/Users/a", { trust: "release" })).toEqual({ key });
    expect(m.asked).toEqual([[CODESIGN, "--verify", "--strict", "-R", `=${RELEASE_REQUIREMENT}`, app], [`${app}/Contents/MacOS/Taskbox`, PERSON_ARG]]);
    expect(RELEASE_REQUIREMENT).toContain(`certificate leaf[subject.OU] = "${TEAM}"`);
    expect(RELEASE_REQUIREMENT).toContain('identifier "is.seams.taskbox"');
    expect(RELEASE_REQUIREMENT).toContain("anchor apple generic");
    expect(RELEASE_REQUIREMENT).toContain("certificate 1[field.1.2.840.113635.100.6.2.6] exists"); // Developer ID's intermediate
  });

  test("an app that isn't is never run: no key, and the log says why and what to do", async () => {
    const m = mac(false);
    const logs: string[] = [];
    expect(await appPersonKey(m.run, app, "/Users/a", { trust: "release", log: (l) => logs.push(l) })).toBeUndefined();
    expect(m.asked).toHaveLength(1);
    expect(logs).toEqual([`${app} isn't Taskbox as its developer signed it (${app}: does not satisfy its designated Requirement), so taskbox doesn't take this Mac's approval key from it. Install taskbox again from its pkg`]);
    // No app at all (an engine outside one), or codesign that can't run: no key either.
    expect(await appPersonKey(m.run, "", "/Users/a", { trust: "release" })).toBeUndefined();
    const broken: Runner = async () => { throw new Error("spawn failed"); };
    expect(await appPersonKey(broken, app, "/Users/a", { trust: "release" })).toBeUndefined();
  });

  test("the dev build's stand-in is said explicitly, and runs no codesign", async () => {
    const m = mac(false);
    expect(await appPersonKey(m.run, app, "/Users/a", STAND_IN)).toEqual({ key });
    expect(m.asked.some((a) => a[0] === CODESIGN)).toBe(false);
  });
});

describe("reading the person key again", () => {
  test("at most once a minute however often it is asked; at once when the app asks; never two at once", async () => {
    let now = 0;
    let reads = 0;
    let release: () => void = () => undefined;
    const r = new PersonReader(async () => {
      reads++;
      await new Promise<void>((res) => (release = res));
      return { key: "k", changed: true };
    }, () => now);
    const first = r.again(true);
    void r.again(true); // one read at a time
    expect(reads).toBe(1);
    release();
    await first;
    expect(r.now).toEqual({ key: "k", changed: true });
    // A turn every 5 s for ten minutes, the key changed all along: ten reads, not 120.
    for (let t = 0; t < 120; t++) {
      now += 5_000;
      const p = r.again();
      release();
      await p;
    }
    expect(reads).toBe(1 + (120 * 5_000) / PERSON_EVERY_MS);
    const p = r.again(true);
    release();
    await p;
    expect(reads).toBe(2 + (120 * 5_000) / PERSON_EVERY_MS);
  });
});

describe("the app asks for a read at once", () => {
  test("recheck, which the app sends once the person accepts a key or hands one over, reads the person key now", async () => {
    const { FakeClock, mac } = await import("./shell-kit.ts");
    const { localHandler } = await import("../src/shell/service.ts");
    const { fileBinding } = await import("../src/shell/setup.ts");
    const m = mac("mac-a", { clock: new FakeClock() });
    await m.agent.start({ loop: false });
    let asked = 0;
    const h = { recheckPerson: () => void asked++, github: async () => ({ state: "done" as const, detail: "" }) };
    const dir = tmp("recheck-");
    const handle = localHandler(m.agent, h as never, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
    const r = await new Promise((res) => void handle({ op: "recheck" }, res, () => {}, () => {}));
    expect(r).toMatchObject({ ok: true });
    expect(asked).toBe(1);
  });
});
