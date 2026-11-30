// The words for a state taskbox should never reach: a bug in taskbox. The sentence that asks for a
// report is the same on every line that says it, so it lives here and nowhere else.
export const ISSUES = "https://github.com/seams-is/taskbox/issues";
export const REPORT = `Report it at ${ISSUES} with the output of taskbox status --json.`;
export const BUG = `This is a bug in taskbox. ${REPORT}`;

// What taskbox did about it first, such as "Nothing was installed.", then the bug sentence.
export const bug = (did?: string): string => (did ? `${did} ${BUG}` : BUG);

// For a state taskbox tries again by itself: a bug only once it stays.
export const BUG_IF_STAYS = `If this stays, it is a bug in taskbox. ${REPORT}`;

// For something that can't be read while an update swaps the install, and should be readable otherwise.
export const UPDATE_OR_BUG = `If an update is running, wait for it to finish: type taskbox status -w to follow it. If none is running, this is a bug in taskbox. ${REPORT}`;

// UPDATE_OR_BUG for a --json error's fix, which holds one line of 120 characters (envelope.ts LINE_MAX).
export const UPDATE_OR_BUG_LINE = `Wait for any update to end. If none is running, it is a bug: report it at ${ISSUES}.`;

// For a controller that can't read a box's answer.
export const SAME_RELEASE_BUG = `Update taskbox on this controller and on the box. If both run the same release, this is a bug in taskbox. ${REPORT}`;

// Check rows end without a full stop.
export const BUG_ROW = BUG.slice(0, -1);
export const BUG_IF_STAYS_ROW = BUG_IF_STAYS.slice(0, -1);

// Whether a line asks for a bug report.
export const isBug = (s: string): boolean => s.includes(ISSUES);
