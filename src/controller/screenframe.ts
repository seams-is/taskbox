// taskbox workspace screen on the controller: the words go to the box with any text to type as
// base64url, since the box's shell line takes plain words only; and a shot's frame, a JPEG the box
// sends in its answer, is saved here as a file the agent opens, in place of the data.
import { chmodSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandSpec } from "../command.ts";
import type { Envelope } from "../envelope.ts";
import { FRAME_MAX, jpegSize, textWord } from "../workspace/screenvm.ts";

const isScreen = (spec: Pick<CommandSpec, "path">) => spec.path.join(" ") === "workspace screen";

// The words with type's text as b64:, so quotes, brackets and $ reach the guest as typed.
export function screenWords(spec: Pick<CommandSpec, "path">, args: readonly string[], words: string[]): string[] {
  if (!isScreen(spec) || args[1] !== "type" || typeof args[2] !== "string" || args[2].startsWith("b64:")) return words;
  const at = words.indexOf("type", 2);
  if (at < 0 || words[at + 1] !== args[2]) return words;
  return [...words.slice(0, at + 1), textWord(args[2]), ...words.slice(at + 2)];
}

// The folder of frames: the agents user's own, at 700, beside its claim keys.
export const framesHere = (userHome: string) => join(userHome, ".taskbox", "screens");

// A shot's frame saved as BOX-ID.jpg, and the answer's data swapped for its path, or why not. The
// box is untrusted here: only a JPEG of the right size, for the workspace asked, is written.
export function saveFrame(spec: Pick<CommandSpec, "path">, userHome: string, box: string, id: string, e: Envelope): { path: string; width: number; height: number } | { why: string } | undefined {
  if (!isScreen(spec) || e.exit !== 0) return undefined;
  const r = e.result as Record<string, unknown> | undefined;
  const f = r?.frame as Record<string, unknown> | undefined;
  if (!r || !f) return undefined;
  const data = f.data;
  delete f.data;
  if (r.id !== id || f.type !== "jpeg" || typeof data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length > Math.ceil((FRAME_MAX * 4) / 3) + 4) return { why: "The box's frame isn't one taskbox reads." };
  const jpeg = Buffer.from(data, "base64");
  const size = jpegSize(jpeg);
  if (!size || jpeg.length > FRAME_MAX) return { why: "The box's frame isn't a JPEG taskbox reads." };
  const dir = framesHere(userHome);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    const uid = process.getuid?.();
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return { why: `${dir} isn't this user's own folder.` };
    chmodSync(dir, 0o700);
    const name = `${box.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 63) || "box"}-${id}.jpg`;
    const path = join(dir, name);
    writeFileSync(`${path}.tmp`, jpeg, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    f.path = path;
    f.width = size.width;
    f.height = size.height;
    return { path, ...size };
  } catch {
    return { why: `The frame couldn't be saved in ${dir}.` };
  }
}
