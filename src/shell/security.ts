// Apple's Security framework, in process (bun:ffi): who is at the other end of the local socket, by the code
// signature of the process that connected, and one generic password item in the login keychain. Nothing here asks
// the person anything: user interaction is turned off, so a keychain that would need a prompt says why instead.
// Tests never call this: they pass fakes (CallerCheck in socket.ts, GithubKey in setup/github.ts).
import { dlopen, FFIType, type Pointer, ptr, read, toArrayBuffer } from "bun:ffi";

// Addresses, as bun:ffi passes and returns them; null is C's NULL.
type Ptr = Pointer | null;
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { say } from "../copy/copy.ts";
import { type AppTrust, TEAM } from "./update/app.ts";

const P = FFIType.ptr;
const LIB = "/usr/lib/libSystem.B.dylib";
const CF = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
const SEC = "/System/Library/Frameworks/Security.framework/Security";
const UTF8 = 0x08000100; // kCFStringEncodingUTF8
const NOT_FOUND = -25300; // errSecItemNotFound
const DUPLICATE = -25299; // errSecDuplicateItem

interface Sys {
  dlopen(path: Pointer, mode: number): Ptr;
  dlsym(lib: Ptr, name: Pointer): Ptr;
}
interface CoreFoundation {
  CFRelease(p: Pointer): void;
  CFStringCreateWithCString(alloc: Ptr, s: Pointer, encoding: number): Ptr;
  CFDataCreate(alloc: Ptr, bytes: Ptr, length: number): Ptr;
  CFDataGetLength(d: Pointer): number | bigint;
  CFDataGetBytePtr(d: Pointer): Ptr;
  CFDictionaryCreate(alloc: Ptr, keys: Pointer, values: Pointer, n: number, keyCallbacks: Pointer, valueCallbacks: Pointer): Ptr;
  CFURLGetFileSystemRepresentation(url: Pointer, resolve: boolean, buf: Pointer, max: number): boolean;
}
interface SecurityFramework {
  SecCodeCopyGuestWithAttributes(host: Ptr, attrs: Pointer, flags: number, out: Pointer): number;
  SecRequirementCreateWithString(text: Pointer, flags: number, out: Pointer): number;
  SecCodeCheckValidity(code: Pointer, flags: number, req: Pointer): number;
  SecCodeCopyPath(code: Pointer, flags: number, out: Pointer): number;
  SecItemCopyMatching(query: Pointer, out: Pointer): number;
  SecItemAdd(attrs: Pointer, out: Ptr): number;
  SecItemUpdate(query: Pointer, attrs: Pointer): number;
  SecItemDelete(query: Pointer): number;
  SecKeychainSetUserInteractionAllowed(allowed: boolean): number;
}

function libs() {
  const sys = dlopen(LIB, {
    dlopen: { args: [P, FFIType.i32], returns: P },
    dlsym: { args: [P, P], returns: P },
  }).symbols as unknown as Sys;
  const cf = dlopen(CF, {
    CFRelease: { args: [P], returns: FFIType.void },
    CFStringCreateWithCString: { args: [P, P, FFIType.u32], returns: P },
    CFDataCreate: { args: [P, P, FFIType.i64], returns: P },
    CFDataGetLength: { args: [P], returns: FFIType.i64 },
    CFDataGetBytePtr: { args: [P], returns: P },
    CFDictionaryCreate: { args: [P, P, P, FFIType.i64, P, P], returns: P },
    CFURLGetFileSystemRepresentation: { args: [P, FFIType.bool, P, FFIType.i64], returns: FFIType.bool },
  }).symbols as unknown as CoreFoundation;
  const sec = dlopen(SEC, {
    SecCodeCopyGuestWithAttributes: { args: [P, P, FFIType.u32, P], returns: FFIType.i32 },
    SecRequirementCreateWithString: { args: [P, FFIType.u32, P], returns: FFIType.i32 },
    SecCodeCheckValidity: { args: [P, FFIType.u32, P], returns: FFIType.i32 },
    SecCodeCopyPath: { args: [P, FFIType.u32, P], returns: FFIType.i32 },
    SecItemCopyMatching: { args: [P, P], returns: FFIType.i32 },
    SecItemAdd: { args: [P, P], returns: FFIType.i32 },
    SecItemUpdate: { args: [P, P], returns: FFIType.i32 },
    SecItemDelete: { args: [P], returns: FFIType.i32 },
    SecKeychainSetUserInteractionAllowed: { args: [FFIType.bool], returns: FFIType.i32 },
  }).symbols as unknown as SecurityFramework;
  const names: Buffer[] = []; // held until loaded
  const cstr = (s: string) => ptr(names[names.push(Buffer.from(`${s}\0`)) - 1]!);
  const handle = (path: string) => sys.dlopen(cstr(path), 2 /* RTLD_NOW */);
  const cfLib = handle(CF);
  const secLib = handle(SEC);
  // A framework's constant: the address of a symbol, or the object a CFStringRef or CFBooleanRef symbol holds.
  const at = (lib: Ptr, name: string): Pointer => {
    const p = sys.dlsym(lib, cstr(name));
    if (!p) throw new Error(say("security.no-symbol", { name }));
    return p;
  };
  const value = (lib: Ptr, name: string) => read.ptr(at(lib, name)) as Pointer;
  const k = Object.fromEntries(
    ["kSecGuestAttributeAudit", "kSecClass", "kSecClassGenericPassword", "kSecAttrService", "kSecAttrAccount", "kSecAttrLabel", "kSecValueData", "kSecReturnData", "kSecUseAuthenticationUI", "kSecUseAuthenticationUIFail"].map((n) => [n, value(secLib, n)]),
  ) as Record<string, Pointer>;
  // Never a keychain prompt from the background process: an item that would need one is refused instead.
  sec.SecKeychainSetUserInteractionAllowed(false);
  return { cf, sec, k, yes: value(cfLib, "kCFBooleanTrue"), keyCallbacks: at(cfLib, "kCFTypeDictionaryKeyCallBacks"), valueCallbacks: at(cfLib, "kCFTypeDictionaryValueCallBacks") };
}
let loaded: ReturnType<typeof libs> | undefined;
const L = () => (loaded ??= libs());

// CF objects made for one call, released when it ends.
// Buffers handed to C are held here too, so none is collected while a call reads it.
class Scope {
  private made: Pointer[] = [];
  private held: unknown[] = [];
  hold(b: Uint8Array | BigUint64Array): Pointer {
    this.held.push(b);
    return ptr(b);
  }
  keep(p: Ptr): Ptr {
    if (p) this.made.push(p);
    return p;
  }
  // A CF object a call must make: none is a bug.
  made1(p: Ptr): Pointer {
    if (!this.keep(p)) throw new Error(say("security.no-symbol", { name: "CF object" }));
    return p!;
  }
  str(s: string): Pointer {
    return this.made1(L().cf.CFStringCreateWithCString(null, this.hold(Buffer.from(`${s}\0`)), UTF8));
  }
  data(b: Uint8Array): Pointer {
    return this.made1(L().cf.CFDataCreate(null, b.length ? this.hold(b) : null, b.length));
  }
  dict(entries: [Pointer, Pointer][]): Pointer {
    const keys = new BigUint64Array(entries.map(([key]) => BigInt(key)));
    const values = new BigUint64Array(entries.map(([, v]) => BigInt(v)));
    return this.made1(L().cf.CFDictionaryCreate(null, this.hold(keys), this.hold(values), entries.length, L().keyCallbacks, L().valueCallbacks));
  }
  // An out parameter: the object a call made, kept for release.
  out(f: (slot: Pointer) => number): { status: number; got: Ptr } {
    const slot = new BigUint64Array(1);
    const status = f(this.hold(slot));
    const got = slot[0] ? (Number(slot[0]) as Pointer) : null;
    return { status, got: status === 0 ? this.keep(got) : null };
  }
  end(): void {
    for (const p of this.made.reverse()) L().cf.CFRelease(p);
    this.made = [];
    this.held = [];
  }
}
function scoped<T>(f: (s: Scope) => T): T {
  const s = new Scope();
  try {
    return f(s);
  } finally {
    s.end();
  }
}

// The code that connected, by its audit token (getsockopt LOCAL_PEERTOKEN, taken when it connected): whether it
// is valid and meets requirement, and where it is on disk. A token from before an exec no longer names a process.
export function codeOf(token: Uint8Array, requirement: string): { path: string } | { why: string } {
  return scoped((s) => {
    const { cf, sec, k } = L();
    const attrs = s.dict([[k.kSecGuestAttributeAudit!, s.data(token)]]);
    const code = s.out((slot) => sec.SecCodeCopyGuestWithAttributes(null, attrs, 0, slot));
    if (!code.got) return { why: say("security.no-code", { status: code.status }) };
    const req = s.out((slot) => sec.SecRequirementCreateWithString(s.str(requirement), 0, slot));
    if (!req.got) return { why: say("security.no-code", { status: req.status }) };
    const valid = sec.SecCodeCheckValidity(code.got, 0, req.got);
    if (valid !== 0) return { why: say("security.not-signed", { status: valid }) };
    const url = s.out((slot) => sec.SecCodeCopyPath(code.got!, 0, slot));
    const buf = new Uint8Array(4096);
    if (!url.got || !cf.CFURLGetFileSystemRepresentation(url.got, true, s.hold(buf), buf.length)) return { why: say("security.no-code", { status: url.status }) };
    return { path: Buffer.from(buf.subarray(0, buf.indexOf(0))).toString("utf8").replace(/\/+$/, "") };
  });
}

// Developer ID, issued by Apple to Workshop's team: the release requirement (update/app.ts) without the bundle's
// identifier, which the engine inside the same app doesn't share. Where the code is says which program it is.
export const TEAM_REQUIREMENT =
  `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${TEAM}"`; // not copy: codesign's requirement language

// Why the process that connected isn't Workshop.app, the app this agent runs inside, signed by Workshop's team;
// undefined when it is. Its CLI (Contents/Helpers/workshop) doesn't count, though signed the same: a bun-compiled
// program runs any code it is handed when started with BUN_BE_BUN=1, and the CLI never sends what is checked here
// (it asks the app: ask-person). A dev build's app is the explicit stand-in: nothing is checked, as for its person
// key (keys.ts). A release that isn't inside an app takes nobody.
export type CallerCheck = (token: Uint8Array | undefined) => string | undefined;
export function callerCheck(app: string, trust: AppTrust, code: typeof codeOf = codeOf): CallerCheck {
  if (trust === "stand-in") return () => undefined;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const ours = app ? [app, join(app, "Contents", "MacOS", "Workshop")].map(real) : [];
  return (token) => {
    if (!ours.length) return say("key.no-app");
    if (!token) return say("security.no-token");
    const c = code(token, TEAM_REQUIREMENT);
    if ("why" in c) return c.why;
    return ours.includes(real(c.path)) ? undefined : say("security.elsewhere", { path: c.path, app });
  };
}

// One generic password item in the login keychain. The agent made it, so macOS lets only code with the agent's
// own signature read it without asking (the item's access list); anything else would need a prompt, which is
// turned off here, so it is refused. read: the value, or undefined when there is none; it throws when the keychain
// couldn't say (locked, or refused), so a failed read is never taken for no item.
export interface KeychainItem {
  read(): string | undefined;
  write(value: string): void;
  forget(): void;
}
export function keychainItem(service: string, account: string, label: string): KeychainItem {
  const base = (s: Scope): [Pointer, Pointer][] => {
    const { k } = L();
    return [[k.kSecClass!, k.kSecClassGenericPassword!], [k.kSecAttrService!, s.str(service)], [k.kSecAttrAccount!, s.str(account)]];
  };
  const fail = (status: number) => new Error(say("security.keychain", { status }));
  return {
    read: () =>
      scoped((s) => {
        const { cf, sec, k, yes } = L();
        const q = s.dict([...base(s), [k.kSecReturnData!, yes], [k.kSecUseAuthenticationUI!, k.kSecUseAuthenticationUIFail!]]);
        const r = s.out((slot) => sec.SecItemCopyMatching(q, slot));
        if (r.status === NOT_FOUND) return undefined;
        if (!r.got) throw fail(r.status);
        const n = Number(cf.CFDataGetLength(r.got));
        return n ? Buffer.from(toArrayBuffer(cf.CFDataGetBytePtr(r.got)!, 0, n)).toString("utf8") : "";
      }),
    write: (value) =>
      scoped((s) => {
        const { sec, k } = L();
        const data = s.data(Buffer.from(value, "utf8"));
        let status = sec.SecItemAdd(s.dict([...base(s), [k.kSecAttrLabel!, s.str(label)], [k.kSecValueData!, data], [k.kSecUseAuthenticationUI!, k.kSecUseAuthenticationUIFail!]]), null);
        if (status === DUPLICATE) status = sec.SecItemUpdate(s.dict([...base(s), [k.kSecUseAuthenticationUI!, k.kSecUseAuthenticationUIFail!]]), s.dict([[k.kSecValueData!, data]]));
        if (status !== 0) throw fail(status);
      }),
    forget: () =>
      scoped((s) => {
        const { sec, k } = L();
        const status = sec.SecItemDelete(s.dict([...base(s), [k.kSecUseAuthenticationUI!, k.kSecUseAuthenticationUIFail!]]));
        if (status !== 0 && status !== NOT_FOUND) throw fail(status);
      }),
  };
}
