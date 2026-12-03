// A bug in taskbox: the sentence that asks for a report is the same on every line, so it lives here.
import { common } from "./copy/index.ts";

export const ISSUES = "https://github.com/seams-is/taskbox/issues";
export const REPORT = common.report(ISSUES);
export const BUG = common.bug(REPORT);

export const bug = (did?: string): string => (did ? `${did} ${BUG}` : BUG);

export const BUG_IF_STAYS = common.bugIfStays(REPORT);

export const UPDATE_OR_BUG = common.updateOrBug(REPORT);

// UPDATE_OR_BUG for a --json error's fix, which holds one line of 120 characters (envelope.ts LINE_MAX).
export const UPDATE_OR_BUG_LINE = common.updateOrBugLine(ISSUES);

export const SAME_RELEASE_BUG = common.sameReleaseBug(REPORT);

export const BUG_ROW = BUG.slice(0, -1);
export const BUG_IF_STAYS_ROW = BUG_IF_STAYS.slice(0, -1);

export const isBug = (s: string): boolean => s.includes(ISSUES);
