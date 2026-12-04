// taskbox's engine: the state machine the Mac app and the CLI both run. Pure: no files, clock, network or
// processes. docs/engine.md says how it fits together.
export * from "./types.ts";
export * from "./time.ts";
export { create, step, stored, type Refusal, type Result } from "./engine.ts";
export { ROWS, type Row } from "./tables.ts";
export { CAPACITY_TRANSITIONS, HEALTH_TRANSITIONS, CHECK_INFO, capacity, health, room, computedTransition } from "./computed.ts";
export { SESSION_TRANSITIONS, REACH_TRANSITIONS, reach } from "./observed.ts";
export { INVARIANTS, checkInvariants, checkTables } from "./invariants.ts";
export { status, headline, peerHeadline, view, type Headline, type View, type Alarm, type NeedsYou } from "./view.ts";
export { BUG, ISSUES, LOG_PATH } from "./report.ts";
