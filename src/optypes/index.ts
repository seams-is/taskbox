// Every op type's declaration (decl.ts), by static import so the engine compiles to one binary. A package adds src/optypes/<package>.ts and one line below, sorted.
import * as availability from "./availability.ts";
import * as connect from "./connect.ts";
import type { OpDecl } from "./decl.ts";
import * as image from "./image.ts";
import * as keys from "./keys.ts";
import * as migrate from "./migrate.ts";
import * as remove from "./remove.ts";
import * as selftest from "./selftest.ts";
import * as settings from "./settings.ts";
import * as tools from "./tools.ts";
import * as update from "./update.ts";
import * as workspace from "./workspace.ts";
import { guard } from "../copy/index.ts";

export const opTypeFiles: readonly { file: string; optypes: readonly OpDecl[] }[] = [
  { file: "availability.ts", optypes: availability.optypes },
  { file: "connect.ts", optypes: connect.optypes },
  { file: "image.ts", optypes: image.optypes },
  { file: "keys.ts", optypes: keys.optypes },
  { file: "migrate.ts", optypes: migrate.optypes },
  { file: "remove.ts", optypes: remove.optypes },
  { file: "selftest.ts", optypes: selftest.optypes },
  { file: "settings.ts", optypes: settings.optypes },
  { file: "tools.ts", optypes: tools.optypes },
  { file: "update.ts", optypes: update.optypes },
  { file: "workspace.ts", optypes: workspace.optypes },
];

export const opDecls = (): OpDecl[] => {
  const all = opTypeFiles.flatMap((f) => f.optypes);
  const names = all.map((d) => d.type);
  if (new Set(names).size !== names.length) throw new Error(guard.opTypesShareFile);
  return all;
};
export const declOf = (type: string): OpDecl | undefined => opDecls().find((d) => d.type === type);
export function opType(type: string): OpDecl {
  const d = declOf(type);
  if (!d) throw new Error(guard.opTypeNotDeclared(type));
  return d;
}
