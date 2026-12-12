// This Mac's own record of its buckets (docs/storage.md): for each bucket it made, the settings it asked for (its
// id, level, readers and writers), written as it sends mb and set; and the keys it keeps as a reader, so they are
// dropped once their bucket is gone. A bucket's key is handed out only from this record, never from what the
// host says. A 0600 file beside the agent's state; tests use memoryBook.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { BucketLevel } from "../../engine/index.ts";

export interface OwnRec {
  id: string;
  level: BucketLevel;
  readers?: string[];
  writers?: string[];
}
export interface Held {
  host: string;
  name: string;
  id: string;
}
interface Data {
  own: Record<string, OwnRec>; // HOST/NAME
  held: Held[];
}

export interface Book {
  own(host: string, name: string): OwnRec | undefined;
  setOwn(host: string, name: string, rec: OwnRec | undefined): void;
  held(): Held[];
  hold(h: Held, yes: boolean): void;
}

function bookOver(load: () => Data, save: (d: Data) => void): Book {
  let d: Data | undefined;
  const data = () => (d ??= load());
  const k = (host: string, name: string) => `${host}/${name}`;
  return {
    own: (host, name) => data().own[k(host, name)],
    setOwn(host, name, rec) {
      const own = { ...data().own };
      if (rec) own[k(host, name)] = rec;
      else delete own[k(host, name)];
      save((d = { ...data(), own }));
    },
    held: () => [...data().held],
    hold(h, yes) {
      const rest = data().held.filter((x) => !(x.host === h.host && x.name === h.name && x.id === h.id));
      save((d = { ...data(), held: yes ? [...rest, h] : rest }));
    },
  };
}

const EMPTY = (): Data => ({ own: {}, held: [] });

export function fileBook(path: string): Book {
  return bookOver(
    () => {
      if (!existsSync(path)) return EMPTY();
      const v = JSON.parse(readFileSync(path, "utf8")) as Partial<Data>;
      return { own: v.own && typeof v.own === "object" ? v.own : {}, held: Array.isArray(v.held) ? v.held : [] };
    },
    (d) => {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
      renameSync(tmp, path);
    },
  );
}

export function memoryBook(): Book & { data(): Data } {
  let saved = EMPTY();
  const b = bookOver(() => saved, (d) => void (saved = d));
  return { ...b, data: () => saved };
}
