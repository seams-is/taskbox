// The git tree ID of a folder as git would write it, from the files alone: what a release statement's tree is.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// As the export computes it, so the tree that was signed is the tree that is installed.
export function gitTreeSha(dir: string): string {
  const sha1 = (type: string, body: Uint8Array) => createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest();
  const tree = (at: string): Buffer => {
    const entries: { name: string; key: string; mode: string; id: Buffer }[] = [];
    for (const name of readdirSync(at)) {
      const st = lstatSync(join(at, name));
      if (st.isDirectory()) entries.push({ name, key: `${name}/`, mode: "40000", id: tree(join(at, name)) });
      else if (st.isFile()) entries.push({ name, key: name, mode: st.mode & 0o111 ? "100755" : "100644", id: sha1("blob", new Uint8Array(readFileSync(join(at, name)))) });
      else throw new Error(`${name} is not a plain file`);
    }
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
    return sha1("tree", Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), e.id]))));
  };
  return tree(dir).toString("hex");
}
