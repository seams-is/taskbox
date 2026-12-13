// Where a bug is reported, and the log to attach: one constant, so every "bug to report" names the same place.
// Plain text here because the engine is pure; test/report.test.ts checks LOG_PATH against the shell's paths.
export const ISSUES = "https://github.com/seams-is/workshop/issues";
export const LOG_PATH = "~/Library/Logs/workshop/agent.log";
export const BUG = `a bug to report at ${ISSUES} (attach ${LOG_PATH})`;
