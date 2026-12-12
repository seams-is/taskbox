// rclone, configured only by environment variables (never a config file): each bucket is a crypt remote over
// the store's own copy of it, either by S3 (versitygw, from any Mac) or as a folder (the bucket's ciphertext,
// shared read-only into a job's VM on the Mac that holds it). Both are built here, from the bucket's key, so they
// always agree on the encryption.
import { createCipheriv, createHmac, randomBytes } from "node:crypto";

// rclone's own "obscure": AES-256-CTR under a key fixed in rclone's source (fs/config/obscure). Not secrecy:
// it is how rclone reads a password from its environment.
const OBSCURE_KEY = Buffer.from("nJNbSHMKVU1r/XxjyIapK9OQGY64Eor79N4WK4uV9jg=", "base64"); // not a pin: rclone's fixed key, in base64
export function obscure(plain: string, iv: Buffer = randomBytes(16)): string {
  const c = createCipheriv("aes-256-ctr", OBSCURE_KEY, iv);
  return Buffer.concat([iv, c.update(plain, "utf8"), c.final()]).toString("base64url");
}

// A bucket's two crypt secrets, from its one 32-byte key: rclone's password and its salt (password2).
export function cryptSecrets(key: Buffer): { password: string; salt: string } {
  const part = (what: string) => createHmac("sha256", key).update(`taskbox bucket ${what}`).digest("hex"); // not copy: a key's label
  return { password: part("password"), salt: part("salt") };
}

export interface Upstream {
  url: string; // the store's S3 address
  access: string;
  secret: string;
  versionAt?: string; // restore: the bucket as it was then (an ISO time)
}

const up = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");
// Every remote's variables: RCLONE_CONFIG_<NAME>_<OPTION>.
const remote = (name: string, o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`RCLONE_CONFIG_${up(name)}_${up(k)}`, v]));

// The bucket, encrypted, over the store's S3: "<name>:" is its plaintext root.
export function cryptOverS3(name: string, bucket: string, key: Buffer, u: Upstream): Record<string, string> {
  const s = cryptSecrets(key);
  return {
    ...remote(`${name}_s3`, { type: "s3", provider: "Other", endpoint: u.url, no_check_bucket: "true", access_key_id: u.access, secret_access_key: u.secret, region: "us-east-1", force_path_style: "true", ...(u.versionAt ? { version_at: u.versionAt } : {}) }),
    ...remote(name, { type: "crypt", remote: `${name}_s3:${bucket}`, password: obscure(s.password), password2: obscure(s.salt) }),
  };
}

// The bucket, encrypted, over a folder holding its ciphertext (versitygw's data/<bucket>): a job's mount.
export function cryptOverFolder(name: string, folder: string, key: Buffer): Record<string, string> {
  const s = cryptSecrets(key);
  return remote(name, { type: "crypt", remote: folder, password: obscure(s.password), password2: obscure(s.salt) });
}

// What every rclone run gets: no config file, no update check, nothing from the caller's environment.
export const RCLONE_BASE: Record<string, string> = { RCLONE_CONFIG: "/dev/null", RCLONE_ASK_PASSWORD: "false" };

// A job's mount, in its VM: read-only, with a 1 s listing cache so new files show at once (spike), and macOS's
// NFS mount there (no kernel extension, no admin rights) or FUSE on Linux.
export function mountArgv(os: "macos" | "linux", bin: string, remoteName: string, at: string): string[] {
  const common = ["--read-only", "--dir-cache-time", "1s", "--vfs-cache-mode", "off"];
  return os === "macos" ? [bin, "nfsmount", `${remoteName}:`, at, ...common] : [bin, "mount", `${remoteName}:`, at, ...common];
}
