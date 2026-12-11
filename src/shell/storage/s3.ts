// The few S3 calls taskbox makes itself, to the store's own versitygw: bucket setup, policies, the pruner's
// listings and deletions, and versitygw's admin API (accounts). Signed with SigV4 (AWS's spec, path-style, one
// region); every call has a time limit. Bucket data never passes here: rclone moves it, through crypt.
import { createHash, createHmac } from "node:crypto";
import { type Clock, realClock } from "../clock.ts";
import { say } from "../../copy/copy.ts";

export interface S3Creds {
  access: string;
  secret: string;
}
export interface S3Target {
  url: string; // http://127.0.0.1:PORT
  unix?: string; // the admin API's own socket
  creds: S3Creds;
}
export type Fetcher = (url: string, init: RequestInit & { unix?: string }) => Promise<Response>;

const REGION = "us-east-1";
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();
// RFC 3986, as SigV4 wants each path segment and query part.
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
// An object's path, each segment encoded (its slashes kept), as it is sent and signed. A name with a "." or ".."
// segment is refused: a URL resolves those, so the request would name another object, or another bucket.
export function objectPath(bucket: string, key: string): string {
  const parts = key.split("/");
  if (parts.some((p) => p === "." || p === "..")) throw new S3Error(0, "BadName", say("storage.dot-name", { bucket, name: JSON.stringify(key).slice(0, 200) }));
  return `/${enc(bucket)}/${parts.map(enc).join("/")}`;
}

// The headers that sign a request (AWS SigV4, single chunk): host, x-amz-date, x-amz-content-sha256, authorization.
export function sign(o: { method: string; url: URL; body: string; creds: S3Creds; at: Date; headers?: Record<string, string> }): Record<string, string> {
  const amz = o.at.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amz.slice(0, 8);
  const hash = sha(o.body);
  const h: Record<string, string> = { ...Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()])), host: o.url.host, "x-amz-date": amz, "x-amz-content-sha256": hash };
  const names = Object.keys(h).sort();
  const query = [...o.url.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  // The path exactly as sent: every caller encodes it (objectPath), so it is signed as it is, never decoded.
  const path = o.url.pathname;
  const canonical = [o.method, path, query, names.map((n) => `${n}:${h[n]}\n`).join(""), names.join(";"), hash].join("\n");
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amz, scope, sha(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${o.creds.secret}`, day), REGION), "s3"), "aws4_request");
  const sig = createHmac("sha256", key).update(toSign).digest("hex");
  return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${o.creds.access}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}` };
}

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    text: string,
  ) {
    super(text);
  }
}

// Text between <tag> and </tag>, each time it comes: versitygw's answers are plain S3 XML.
export const tags = (xml: string, tag: string): string[] => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]!);
const tag = (xml: string, t: string) => tags(xml, t)[0];
const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface Version {
  key: string;
  id: string;
  latest: boolean;
  marker: boolean; // a delete marker
  at: number; // LastModified; NaN when it can't be read
  size: number;
}
export interface Upload {
  key: string;
  id: string;
  at: number; // NaN when it can't be read
}

export class S3 {
  constructor(
    private t: S3Target,
    private fetcher: Fetcher = fetch as Fetcher,
    private clock: Clock = realClock,
    private limitMs = 60_000,
  ) {}

  // path: already encoded, as objectPath makes it; sent and signed as it is.
  async call(method: string, path: string, query: Record<string, string> = {}, body = "", headers: Record<string, string> = {}): Promise<string> {
    const url = new URL(path, this.t.url);
    if (url.pathname !== path) throw new S3Error(0, "BadName", say("storage.path-changed", { path: path.slice(0, 200) }));
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    // Signed with the host; sent without it, as fetch sets the same one itself.
    const { host: _, ...signed } = sign({ method, url, body, creds: this.t.creds, at: new Date(this.clock.now()), headers });
    const r = await this.fetcher(url.toString(), { method, headers: signed, ...(body ? { body } : {}), signal: this.clock.timeout(this.limitMs), ...(this.t.unix ? { unix: this.t.unix } : {}) });
    const text = await r.text();
    if (r.status >= 300) throw new S3Error(r.status, tag(text, "Code") ?? String(r.status), `${method} ${path}: ${r.status} ${tag(text, "Code") ?? ""} ${tag(text, "Message") ?? ""}`.trim());
    return text;
  }

  async buckets(): Promise<string[]> {
    return tags(await this.call("GET", "/"), "Name").map(unxml);
  }
  async makeBucket(b: string): Promise<void> {
    try {
      await this.call("PUT", `/${b}`);
    } catch (e) {
      if (!(e instanceof S3Error && (e.code === "BucketAlreadyOwnedByYou" || e.code === "BucketAlreadyExists"))) throw e;
    }
  }
  async versioning(b: string): Promise<void> {
    // not copy: S3's own XML
    await this.call("PUT", `/${b}`, { versioning: "" }, '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>');
  }
  async policy(b: string, p: object | undefined): Promise<void> {
    if (!p) {
      await this.call("DELETE", `/${b}`, { policy: "" }).catch((e) => {
        if (!(e instanceof S3Error && e.status === 404)) throw e;
      });
      return;
    }
    await this.call("PUT", `/${b}`, { policy: "" }, JSON.stringify(p));
  }
  async dropBucket(b: string): Promise<void> {
    await this.call("DELETE", `/${b}`).catch((e) => {
      if (!(e instanceof S3Error && e.code === "NoSuchBucket")) throw e;
    });
  }

  // Every version and delete marker in a bucket, a page at a time.
  async *versions(b: string): AsyncGenerator<Version[]> {
    let km: string | undefined;
    let vm: string | undefined;
    for (;;) {
      const x = await this.call("GET", `/${b}`, { versions: "", "max-keys": "1000", ...(km ? { "key-marker": km } : {}), ...(vm ? { "version-id-marker": vm } : {}) });
      const one = (s: string, marker: boolean): Version => ({
        key: unxml(tag(s, "Key") ?? ""), id: tag(s, "VersionId") ?? "null", latest: tag(s, "IsLatest") === "true", marker, at: Date.parse(tag(s, "LastModified") ?? ""), size: Number(tag(s, "Size") ?? 0),
      });
      yield [...tags(x, "Version").map((s) => one(s, false)), ...tags(x, "DeleteMarker").map((s) => one(s, true))];
      if (tag(x, "IsTruncated") !== "true") return;
      km = unxml(tag(x, "NextKeyMarker") ?? "");
      vm = tag(x, "NextVersionIdMarker");
      if (!km) return;
    }
  }
  async dropVersion(b: string, key: string, id: string): Promise<void> {
    await this.call("DELETE", objectPath(b, key), { versionId: id });
  }
  async drop(b: string, key: string): Promise<void> {
    await this.call("DELETE", objectPath(b, key));
  }
  async uploads(b: string): Promise<Upload[]> {
    const x = await this.call("GET", `/${b}`, { uploads: "" });
    return tags(x, "Upload").map((s) => ({ key: unxml(tag(s, "Key") ?? ""), id: tag(s, "UploadId") ?? "", at: Date.parse(tag(s, "Initiated") ?? "") }));
  }
  async abort(b: string, key: string, id: string): Promise<void> {
    await this.call("DELETE", objectPath(b, key), { uploadId: id });
  }

  // versitygw's admin API, on its own socket: an account per short-lived key (role user: no buckets of its own).
  async createUser(c: S3Creds): Promise<void> {
    await this.call("PATCH", "/create-user", {}, `<Account><Access>${xmlText(c.access)}</Access><Secret>${xmlText(c.secret)}</Secret><Role>user</Role><UserID>0</UserID><GroupID>0</GroupID><ProjectID>0</ProjectID></Account>`);
  }
  async deleteUser(access: string): Promise<void> {
    await this.call("PATCH", "/delete-user", { access });
  }
  async users(): Promise<string[]> {
    return tags(await this.call("PATCH", "/list-users"), "Access").map(unxml);
  }
}
