// Bucket keys, one random 32-byte key per bucket, kept in the key holder's own Keychain (docs/storage.md §5): the
// store never holds one. A bucket is named on its host, so a key is kept as HOST/BUCKET. Tests use memoryKeys:
// nothing here may touch the Keychain of the Mac the tests run on.
import { randomBytes } from "node:crypto";
import type { Runner } from "../run.ts";
import { say } from "../../copy/copy.ts";

export interface KeyStore {
  get(host: string, bucket: string): Promise<Buffer | undefined>;
  set(host: string, bucket: string, key: Buffer): Promise<void>;
  drop(host: string, bucket: string): Promise<void>;
}

export const newKey = () => randomBytes(32);
const SERVICE = "taskbox bucket key"; // not copy: the Keychain item's name
const SECURITY = "/usr/bin/security";
const account = (host: string, bucket: string) => `${host}/${bucket}`;
// The key's hex, which `security` prints; a malformed one is no key.
const keyOf = (s: string) => (/^[0-9a-f]{64}$/.test(s.trim()) ? Buffer.from(s.trim(), "hex") : undefined);

// The login Keychain, by macOS's own security tool. The key never goes on a command line: it is written to
// security's standard input (its interactive mode), and read back from its output.
export function keychainKeys(run: Runner, home: string): KeyStore {
  const o = { limitMs: 20_000, maxBytes: 4_000, env: { HOME: home } };
  return {
    async get(host, bucket) {
      const r = await run([SECURITY, "find-generic-password", "-s", SERVICE, "-a", account(host, bucket), "-w"], o);
      return r.code === 0 ? keyOf(r.stdout) : undefined;
    },
    async set(host, bucket, key) {
      // -U replaces one already there. Quoted for security's own line parser: names are [a-z0-9-] and hex.
      const line = `add-generic-password -U -s "${SERVICE}" -a "${account(host, bucket)}" -w ${key.toString("hex")}\n`;
      const r = await run([SECURITY, "-i"], { ...o, stdin: new TextEncoder().encode(line) });
      if (r.code !== 0) throw new Error(r.stderr.trim() || say("words.exit", { code: String(r.code) }));
    },
    async drop(host, bucket) {
      await run([SECURITY, "delete-generic-password", "-s", SERVICE, "-a", account(host, bucket)], o);
    },
  };
}

export function memoryKeys(): KeyStore & { all: Map<string, Buffer> } {
  const all = new Map<string, Buffer>();
  return {
    all,
    get: async (h, b) => all.get(account(h, b)),
    set: async (h, b, k) => void all.set(account(h, b), k),
    drop: async (h, b) => void all.delete(account(h, b)),
  };
}
