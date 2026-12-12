// taskbox bucket and taskbox storage (docs/storage.md): the CLI's side. Buckets are made, changed and removed by
// commands to the Mac that holds them; their files move with rclone, run here, over a crypt remote this Mac's
// agent opens (the bucket's key and an hour's credentials). Each command does what the app does, one to one.
import type { BucketSpec, StorageStatus } from "../engine/index.ts";
import { dateText } from "../engine/index.ts";
import type { Command, Ctx } from "./main.ts";
import { withPerson } from "./cli-person.ts";
import { cryptOverS3, RCLONE_BASE } from "./storage/rclone.ts";
import { say } from "../copy/copy.ts";

type Row = { mac: string } & StorageStatus;
type BucketRow = StorageStatus["buckets"][number];
const JSON_FLAG = { name: "json" };
const ON = { name: "on", arg: "MAC" };
const SPEC_FLAGS = [ON, { name: "readers", arg: "MAC,…" }, { name: "writers", arg: "MAC,…" }, { name: "history", arg: "DAYS" }, { name: "expire", arg: "DAYS" }];

// Each Mac's storage, as the view has it (view.ts View.storage).
const storages = (v: Record<string, unknown>) => ((v.view as { storage?: Row[] } | undefined)?.storage) ?? [];
const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
// "7", "7d": whole days.
const days = (s: string | true | undefined): number | undefined | string => {
  if (s === undefined) return undefined;
  const m = typeof s === "string" ? /^(\d+)d?$/.exec(s.trim()) : null;
  return m ? Number(m[1]) : say("cli.bucket.days", { value: String(s) });
};
export const sizeText = (n: number | undefined) => {
  if (n === undefined) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) (n /= 1000), i++;
  return `${i ? n.toFixed(1) : n} ${u[i]}`;
};

// s3://NAME/PATH, as aws writes it: the bucket and the path in it; anything else is a path on this Mac.
export function bucketPath(s: string): { name: string; path: string } | undefined {
  const m = /^s3:\/\/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(s);
  return m ? { name: m[1]!, path: m[2] ?? "" } : undefined;
}

// Which Mac holds the bucket: --on, else the one Mac whose storage has it, else this Mac.
function hostOf(c: Ctx, v: Record<string, unknown>, name?: string): string | { why: string } {
  const on = typeof c.flags.on === "string" ? c.flags.on : undefined;
  if (on) return on;
  const has = storages(v).filter((s) => !name || s.buckets.some((b) => b.name === name)).map((s) => s.mac);
  if (name && has.length > 1) return { why: say("cli.bucket.which", { name, macs: has.join(", ") }) };
  if (has.length === 1) return has[0]!;
  const offering = storages(v).filter((s) => s.state === "on").map((s) => s.mac);
  if (!name && offering.length === 1) return offering[0]!;
  return String(v.name);
}

// The flags as a bucket's settings, over what it has now.
type Asked = Omit<BucketSpec, "id"> & { id?: string }; // mb's id is made where its key is
function specOf(c: Ctx, name: string, was?: BucketRow): Asked | string {
  const history = days(c.flags.history);
  const expire = days(c.flags.expire);
  if (typeof history === "string") return history;
  if (typeof expire === "string") return expire;
  const priv = typeof c.flags.readers === "string" ? list(c.flags.readers) : undefined;
  const writers = typeof c.flags.writers === "string" ? list(c.flags.writers) : was?.writers;
  const level = priv ? "private" : (was?.level ?? "paired");
  const readers = priv ?? (level === "private" ? was?.readers : undefined);
  return {
    name, ...(was ? { id: was.id } : {}), level, historyDays: history ?? was?.historyDays ?? 7,
    ...(readers?.length ? { readers } : {}), ...(writers?.length ? { writers } : {}),
    ...((expire ?? was?.expireDays) !== undefined ? { expireDays: (expire ?? was?.expireDays)! } : {}),
  };
}

// rclone, run here over the bucket opened for this Mac.
async function rclone(c: Ctx, on: string | undefined, name: string, write: boolean, args: (remote: string) => string[], versionAt?: string): Promise<number> {
  if (!c.io.spawn) return c.fail(say("cli.bucket.no-spawn"));
  const r = await c.io.call({ op: "bucket", do: "open", name, write, ...(on ? { on } : {}) });
  if (!r.ok) return c.fail(String(r.why ?? ""));
  const key = Buffer.from(String(r.key), "hex");
  const up = { url: String(r.url), access: String(r.access), secret: String(r.secret) };
  const env = { ...RCLONE_BASE, ...cryptOverS3("b", name, key, up), ...(versionAt ? cryptOverS3("old", name, key, { ...up, versionAt }) : {}) };
  const code = await c.io.spawn([String(r.rclone), ...args("b:")], env);
  return code === 0 ? 0 : c.fail(say("cli.bucket.rclone-failed", { code }));
}

// The Mac that holds the bucket, undefined when it is this one.
async function opened(c: Ctx, name: string): Promise<{ on: string | undefined } | number> {
  const v = await c.view();
  const host = hostOf(c, v, name);
  if (typeof host !== "string") return c.fail(host.why);
  return { on: host === v.name ? undefined : host };
}

function storageLines(rows: Row[]): string[] {
  if (!rows.length) return [say("cli.storage.none")];
  const out: string[] = [];
  for (const s of rows) {
    const until = s.until ? dateText(s.until) : "";
    out.push(say(s.state === "winding-down" ? "cli.storage.winding-down" : s.state === "off-kept" ? "cli.storage.kept" : "cli.storage.state", { mac: s.mac, state: s.state, date: until }) + (s.up === false && s.why ? ` (${s.why})` : ""));
    for (const b of s.buckets) {
      const who = b.level === "private" ? say("cli.bucket.private-to", { macs: [b.owner, ...(b.readers ?? [])].join(", ") }) : say("cli.bucket.paired");
      out.push(`  ${b.name.padEnd(24)} ${b.owner.padEnd(14)} ${who.padEnd(22)} ${sizeText(b.live).padStart(9)} ${say("cli.bucket.history", { size: sizeText(b.history), days: b.historyDays })}`);
    }
  }
  return out;
}

async function make(c: Ctx, set: boolean): Promise<number> {
  const name = c.rest[0];
  if (!name) return c.fail(say(set ? "cli.bucket.set-usage" : "cli.bucket.mb-usage"));
  const v = await c.view();
  const host = hostOf(c, v, set ? name : undefined);
  if (typeof host !== "string") return c.fail(host.why);
  const was = storages(v).find((s) => s.mac === host)?.buckets.find((b) => b.name === name);
  if (set && !was) return c.fail(say("storage.no-bucket", { name, mac: host }));
  const spec = specOf(c, name, was);
  if (typeof spec === "string") return c.fail(spec);
  const on = host === v.name ? undefined : host;
  const r = await c.io.call({ op: "bucket", do: set ? "set" : "make", spec, ...(on ? { on } : {}) });
  // Keeping less takes the person at this Mac, the bucket's owner: asked once, in Taskbox.
  if (set) return c.answer(await withPerson(c, r, { type: "bucket-set", bucket: spec }, String(v.name), on ? { on } : {}), say("cli.bucket.set", { name, mac: host }));
  return c.answer(r, say("cli.bucket.made", { name, mac: host }));
}

export const BUCKET_COMMANDS: Command[] = [
  { name: "bucket mb", args: "NAME", max: 1, flags: SPEC_FLAGS, group: 3, help: () => say("cli.help.bucket-mb"), run: (c) => make(c, false) },
  { name: "bucket set", args: "NAME", max: 1, flags: SPEC_FLAGS, group: 3, help: () => say("cli.help.bucket-set"), run: (c) => make(c, true) },
  {
    name: "bucket rb", args: "NAME", max: 1, flags: [ON], group: 3, help: () => say("cli.help.bucket-rb"),
    async run(c) {
      const name = c.rest[0];
      if (!name) return c.fail(say("cli.bucket.rb-usage"));
      const o = await opened(c, name);
      if (typeof o === "number") return o;
      const r = await c.io.call({ op: "bucket", do: "remove", name, ...(o.on ? { on: o.on } : {}) });
      const me = String((await c.view()).name);
      return c.answer(await withPerson(c, r, { type: "bucket-remove", name }, me, o.on ? { on: o.on } : {}), say("cli.bucket.removed", { name }));
    },
  },
  {
    name: "bucket ls", args: "[s3://NAME/PATH]", max: 1, flags: [ON, JSON_FLAG], group: 3, help: () => say("cli.help.bucket-ls"),
    async run(c) {
      if (!c.rest[0]) {
        const rows = storages(await c.view()).filter((s) => typeof c.flags.on !== "string" || s.mac === c.flags.on);
        if (c.flags.json) return c.io.out(JSON.stringify(rows)), 0;
        for (const l of storageLines(rows)) c.io.out(l);
        return 0;
      }
      const p = bucketPath(c.rest[0]);
      if (!p) return c.fail(say("cli.bucket.path", { path: c.rest[0] }));
      const o = await opened(c, p.name);
      if (typeof o === "number") return o;
      return rclone(c, o.on, p.name, false, (b) => ["lsl", `${b}${p.path}`]);
    },
  },
  {
    // not copy: the command's syntax
    name: "bucket cp", args: "FROM TO", max: 2, flags: [ON], group: 3, help: () => say("cli.help.bucket-cp"),
    async run(c) {
      const [from, to] = c.rest;
      if (!from || !to) return c.fail(say("cli.bucket.cp-usage"));
      const src = bucketPath(from);
      const dst = bucketPath(to);
      if (!!src === !!dst) return c.fail(say("cli.bucket.cp-usage"));
      const p = (src ?? dst)!;
      const o = await opened(c, p.name);
      if (typeof o === "number") return o;
      // A folder: everything in it; a file: that file, to the name given.
      const folder = src ? from.endsWith("/") || !p.path : !!c.io.folder?.(from);
      const local = src ? to : from;
      return rclone(c, o.on, p.name, !!dst, (b) => [folder ? "copy" : "copyto", ...(src ? [`${b}${p.path}`, local] : [local, `${b}${p.path}`]), "--progress"]);
    },
  },
  {
    name: "bucket rm", args: "s3://NAME/PATH", max: 1, flags: [ON], group: 3, help: () => say("cli.help.bucket-rm"),
    async run(c) {
      const p = c.rest[0] ? bucketPath(c.rest[0]) : undefined;
      if (!p || !p.path) return c.fail(say("cli.bucket.rm-usage"));
      const o = await opened(c, p.name);
      if (typeof o === "number") return o;
      return rclone(c, o.on, p.name, true, (b) => (p.path.endsWith("/") ? ["delete", `${b}${p.path}`] : ["deletefile", `${b}${p.path}`]));
    },
  },
  {
    name: "bucket restore", args: "s3://NAME/PATH", max: 1, flags: [{ name: "at", arg: "TIME", required: true }, ON], group: 3, help: () => say("cli.help.bucket-restore"),
    async run(c) {
      const p = c.rest[0] ? bucketPath(c.rest[0]) : undefined;
      const at = typeof c.flags.at === "string" ? c.flags.at.trim() : "";
      if (!p) return c.fail(say("cli.bucket.restore-usage"));
      // rclone's own forms: a time (2026-12-11T09:00:00Z) or how long ago (2h, 3d).
      if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?)?$|^\d+[smhdw]$/.test(at)) return c.fail(say("cli.bucket.at", { at }));
      const o = await opened(c, p.name);
      if (typeof o === "number") return o;
      const folder = !p.path || p.path.endsWith("/");
      return rclone(c, o.on, p.name, true, (b) => [folder ? "copy" : "copyto", `old:${p.path}`, `${b}${p.path}`, "--progress"], at);
    },
  },
  {
    // not copy: the command's syntax
    name: "bucket export", args: "NAME DIR", max: 2, flags: [ON], group: 3, help: () => say("cli.help.bucket-export"),
    async run(c) {
      const [name, dir] = c.rest;
      if (!name || !dir) return c.fail(say("cli.bucket.export-usage"));
      const o = await opened(c, name);
      if (typeof o === "number") return o;
      return rclone(c, o.on, name, false, (b) => ["copy", b, dir, "--progress"]);
    },
  },
  { name: "bucket", hidden: true, group: 3, help: () => "", run: async (c) => c.fail(say("cli.bucket.usage")) },
  {
    name: "storage", args: "[MAC]", max: 1, flags: [JSON_FLAG], group: 3, help: () => say("cli.help.storage"),
    async run(c) {
      const rows = storages(await c.view()).filter((s) => !c.rest[0] || s.mac === c.rest[0]);
      if (c.flags.json) return c.io.out(JSON.stringify(rows)), 0;
      for (const l of storageLines(rows)) c.io.out(l);
      return 0;
    },
  },
  {
    name: "storage close", max: 0, here: true, flags: [{ name: "days", arg: "N" }, { name: "now" }, { name: "delete" }], group: 3, help: () => say("cli.help.storage-close"),
    async run(c) {
      const d = days(c.flags.days);
      if (typeof d === "string") return c.fail(d);
      const event = { type: "storage-close", keep: !c.flags.delete, ...(c.flags.now ? { now: true } : {}), ...(d !== undefined ? { days: d } : {}) };
      const v = await c.view();
      return c.answer(await withPerson(c, await c.send(event), event, String(v.name)), say(c.flags.now ? "cli.storage.closing" : "cli.storage.winding"));
    },
  },
  { name: "storage cancel", max: 0, here: true, group: 3, help: () => say("cli.help.storage-cancel"), run: async (c) => c.answer(await c.send({ type: "storage-cancel" }), say("cli.storage.cancelled")) },
  {
    name: "storage delete", max: 0, here: true, group: 3, help: () => say("cli.help.storage-delete"),
    async run(c) {
      const event = { type: "storage-delete" };
      const v = await c.view();
      return c.answer(await withPerson(c, await c.send(event), event, String(v.name)), say("cli.storage.deleted"));
    },
  },
];
