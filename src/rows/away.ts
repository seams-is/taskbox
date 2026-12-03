import { brokerBeatRow, guardBeatRow } from "../awaychecks.ts";
import { status } from "../copy/index.ts";
import type { Row } from "../core/rows.ts";

export const BEAT_ROWS: Row[] = [
  { name: status.rowGuardBeat, fn: guardBeatRow, order: 2111, in: ["check", "away"] },
  { name: status.rowKeyBrokerBeat, fn: brokerBeatRow, order: 2112, in: ["check", "away"] },
];
