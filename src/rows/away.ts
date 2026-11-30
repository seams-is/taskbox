import { brokerBeatRow, guardBeatRow } from "../awaychecks.ts";
import type { Row } from "../core/rows.ts";

export const BEAT_ROWS: Row[] = [
  { name: "Guard beat", fn: guardBeatRow, order: 2111, in: ["check", "away"] },
  { name: "Key broker beat", fn: brokerBeatRow, order: 2112, in: ["check", "away"] },
];
