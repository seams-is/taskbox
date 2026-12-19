// taskbox's engine: the state machine the Mac app and the CLI both run. Pure: no files, clock, network or
// processes. docs/engine.md says how it fits together.
export * from "./types.ts";
export * from "./time.ts";
export { copy, create, scan, step, stepScanningAll, stored, storedView, CODES, isCode, type Code, type Refusal, type Result } from "./engine.ts";
export { idsOf, migrate } from "./migrate.ts";
export { isMachineId, MACHINE_ID, machineId, personId } from "./ids.ts";
export { busyWith, idle, nameOf, progressProblem, ROWS, type Row, warmUnwanted } from "./tables.ts";
export { CAPACITY_TRANSITIONS, HEALTH_TRANSITIONS, CHECK_INFO, checkText, stuckText, exportProblem, OFFER_NAMES, OFFER_WORDS, capacity, health, load, offerRows, place, room, computedTransition, type OfferRow } from "./computed.ts";
export { REACH_TRANSITIONS, awakeSince, reach } from "./observed.ts";
export { INVARIANTS, checkInvariants, checkLoaded, checkTables } from "./invariants.ts";
export { status, shownItems, history, historyQuery, RECENT_MS, RECENT_MAX, PAGE_MAX, type HistoryRow, type HistoryQuery, waitingFor, progressOf, progressText, reasonText, headline, peerHeadline, peerOffers, view, quitEnds, QUIT_SAYS, pairingGrant, spaced, unpairEnds, type Headline, type View, type Alarm, type NeedsYou } from "./view.ts";
export { BUG, ISSUES, LOG_PATH } from "./report.ts";
