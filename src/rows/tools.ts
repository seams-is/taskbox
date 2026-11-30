import type { Check, CheckContext } from "../checks.ts";
import { readStateJson } from "../config.ts";
import type { Row } from "../core/rows.ts";
import { toolsRow, toolsStateOf } from "../tools/state.ts";

export async function toolsCheck(c: CheckContext): Promise<Omit<Check, "name">> {
  return toolsRow(toolsStateOf(readStateJson<{ tools?: unknown }>(c.paths.loopState)?.tools));
}

export const TOOL_ROWS: Row[] = [{ name: "Tool cache", fn: toolsCheck, order: 8030, in: ["check"] }];
