// The unsigned statement CI puts on a draft. What this release reads is set here: the settings schema,
// the answers versions (N and N-1) and the oldest release that may update to it.
import { REVOKES } from "./revokes.ts";
import { channelOf, parseStatement, parseVersion, type Statement, statementText, tagOf, tarballName } from "../release.ts";

// The words this module prints.
const words = {
  draftNotAVersion: (version: string) => `${version} isn't a release version`,
  draftNoRevokeList: (asset: string) => `the release carries no ${asset}`,
  draftStatementUnreadable: "the statement isn't one Workshop reads: check each value",
} as const;

// The newest answers version a statement declares (N in ANSWERS).
const ANSWERS_V = 4;

export const SETTINGS_SCHEMA: [number, number] = [4, 4];
export const ANSWERS: [number, number] = [ANSWERS_V - 1, ANSWERS_V];
// The app updates only from the app: a v3 box that sees a v4 release refuses it ("needs v4.0.0-rc.1 or later
// first") rather than install its tarball, and moves to v4 through the pkg.
export const MIN_FROM = "4.0.0-rc.1";

export function draftStatement(o: { version: string; commit: string; tree: string; sha256: string; assets: Record<string, string>; pr: number; mergedAt: string; notes: string }): string {
  if (!parseVersion(o.version)) throw new Error(words.draftNotAVersion(o.version));
  // Every release names its revoke list, so a box can tell a list that is gone from none.
  if (o.assets[REVOKES] === undefined) throw new Error(words.draftNoRevokeList(REVOKES));
  const s: Statement = {
    v: 1,
    name: "workshop",
    version: o.version,
    channel: channelOf(o.version),
    tag: tagOf(o.version),
    tarball: tarballName(o.version),
    sha256: o.sha256,
    tree: o.tree,
    assets: o.assets,
    minFrom: MIN_FROM,
    settingsSchema: SETTINGS_SCHEMA,
    answers: ANSWERS,
    pr: o.pr,
    mergedAt: o.mergedAt.replace(/\.\d{3}Z$/, "Z"),
    commit: o.commit,
    notes: o.notes.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 2000),
  };
  const text = statementText(s);
  if (!parseStatement(text)) throw new Error(words.draftStatementUnreadable);
  return text;
}
