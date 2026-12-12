// Bucket keys, one random 32-byte key per bucket, kept in the key holder's own Keychain (docs/storage.md §5): the
// store never holds one. A bucket is named on its host and known by its random id, so a key is kept as
// HOST/BUCKET/ID: a name removed and made again is a new bucket, whose key no old one stands in for. Tests use
// memoryKeys: nothing here may touch the Keychain of the Mac the tests run on.
import { randomBytes } from "node:crypto";
import type { Runner } from "../run.ts";
import { MAC_NAME } from "../wire.ts";
import { BUCKET_ID } from "../../engine/index.ts";
import { say } from "../../copy/copy.ts";

export interface KeyStore {
  get(host: string, bucket: string, id: string): Promise<Buffer | undefined>;
  set(host: string, bucket: string, id: string, key: Buffer): Promise<void>;
  drop(host: string, bucket: string, id: string): Promise<void>;
}

export const newKey = () => randomBytes(32);
export const newBucketId = () => randomBytes(16).toString("hex");
export const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const SERVICE = "taskbox bucket key"; // not copy: the Keychain item's name
const SECURITY = "/usr/bin/security";
// The item's account, from names checked here: they go on security's own command line, so nothing else may.
export function account(host: string, bucket: string, id: string): string {
  if (!MAC_NAME.test(host) || !BUCKET_NAME.test(bucket) || !BUCKET_ID.test(id)) throw new Error(say("storage.bad-names", { what: `${host}/${bucket}/${id}`.slice(0, 200) }));
  return `${host}/${bucket}/${id}`;
}
// The key's hex, which `security` prints; a malformed one is no key.
const keyOf = (s: string) => (/^[0-9a-f]{64}$/.test(s.trim()) ? Buffer.from(s.trim(), "hex") : undefined);

// The login Keychain, by macOS's own security tool. The key never goes on a command line: it is written to
// security's standard input (its interactive mode), and read back from its output.
export function keychainKeys(run: Runner, home: string): KeyStore {
  const o = { limitMs: 20_000, maxBytes: 4_000, env: { HOME: home } };
  return {
    async get(host, bucket, id) {
      const r = await run([SECURITY, "find-generic-password", "-s", SERVICE, "-a", account(host, bucket, id), "-w"], o);
      return r.code === 0 ? keyOf(r.stdout) : undefined;
    },
    async set(host, bucket, id, key) {
      // -U replaces one already there. Quoted for security's own line parser: account() lets in only names and hex.
      const line = `add-generic-password -U -s "${SERVICE}" -a "${account(host, bucket, id)}" -w ${key.toString("hex")}\n`;
      const r = await run([SECURITY, "-i"], { ...o, stdin: new TextEncoder().encode(line) });
      if (r.code !== 0) throw new Error(r.stderr.trim() || say("words.exit", { code: String(r.code) }));
    },
    async drop(host, bucket, id) {
      await run([SECURITY, "delete-generic-password", "-s", SERVICE, "-a", account(host, bucket, id)], o);
    },
  };
}

export function memoryKeys(): KeyStore & { all: Map<string, Buffer> } {
  const all = new Map<string, Buffer>();
  return {
    all,
    get: async (h, b, i) => all.get(account(h, b, i)),
    set: async (h, b, i, k) => void all.set(account(h, b, i), k),
    drop: async (h, b, i) => void all.delete(account(h, b, i)),
  };
}
