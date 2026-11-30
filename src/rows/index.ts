// Every check row, from every package with rows (core/rows.ts). A package adds a file here exporting its Row[] and one line in allRows, sorted. The list is built on first use because the row modules import each other.
// Places, by number: away from 100, pre-start from 1000, the rest of check from 2000, check-only from 8000, install preflight from 1000 in its own place.
import { AWAY_ONLY } from "../away.ts";
import { CHECK_EXTRA, INSTALL_PREFLIGHT, PRESTART } from "../checks.ts";
import { type Place, type Row, type RowFn, numbered, rowsFor, rowsProblem } from "../core/rows.ts";
import { PF_ROWS } from "../pfstarts.ts";
import { SECOND_KEY_ROW, secondKeyRow } from "../queue.ts";
import { ACCOUNT_ROWS } from "./accounts.ts";
import { BEAT_ROWS } from "./away.ts";
import { CLOCK_ROWS } from "./clock.ts";
import { CONNECT_ROWS } from "./connect.ts";
import { GUARD_ROWS } from "./guard.ts";
import { KEY_ROWS } from "./keys.ts";
import { NET_ROWS } from "./net.ts";
import { OP_ROWS } from "./ops.ts";
import { SETTINGS_ROWS } from "./settings.ts";
import { SIZE_ROWS } from "./sizes.ts";
import { TOOL_ROWS } from "./tools.ts";
import { TRUST_ROWS } from "../trust.ts";
import { WORKSPACE_ROWS } from "./workspaces.ts";

function v2Rows(): Row[] {
  return [
    ...numbered(AWAY_ONLY, 100, ["away"]),
    ...numbered(PRESTART, 1000, ["prestart", "check", "away"]),
    ...numbered(CHECK_EXTRA, 2000, ["check", "away"]),
    { name: SECOND_KEY_ROW, fn: secondKeyRow as RowFn, order: 8000, in: ["check"] },
    ...numbered(INSTALL_PREFLIGHT, 1000, ["preflight"]),
  ];
}

let built: Row[] | undefined;
export function allRows(): Row[] {
  if (built) return built;
  const rows = [
    ...v2Rows(),
    ...PF_ROWS,
    ...ACCOUNT_ROWS,
    ...BEAT_ROWS,
    ...CLOCK_ROWS,
    ...CONNECT_ROWS,
    ...GUARD_ROWS,
    ...KEY_ROWS,
    ...NET_ROWS,
    ...OP_ROWS,
    ...SETTINGS_ROWS,
    ...SIZE_ROWS,
    ...TOOL_ROWS,
    ...TRUST_ROWS,
    ...WORKSPACE_ROWS,
  ];
  const why = rowsProblem(rows);
  if (why) throw new Error(`the check rows can't be used: ${why}`);
  return (built = rows);
}

export const rows = (place: Place, c?: Parameters<NonNullable<Row["when"]>>[0]) => rowsFor(allRows(), place, c);
