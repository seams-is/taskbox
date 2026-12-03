// The live screen a bare taskbox opens at a terminal, on the controller and at a box.
// Every line taskbox prints here lives in this folder. Edit the words; keep the ${...} parts.

export const tui = {
  // The title and the empty list
  title: (version: string) => `taskbox ${version}`.trim(),
  titleBox: (version: string, box: string) => `taskbox ${version ? `${version} ` : ""}on ${box}`,
  noBoxes: "No boxes paired yet. Type taskbox box add to pair one.",
  // How fresh the view is, beside the title
  updated: (time: string) => `updated ${time}`,
  refreshing: "refreshing...",
  thisBox: "this box",
  thisMac: "this Mac",
  thisMacName: (name: string) => `${name} (this Mac)`,
  // The keys that act on the picked machine
  actions: (name: string, keys: string) => `${name}: ${keys}`,
  actionsBox: "p pause · u update · c check · l log",
  actionsSelf: "u update · c check · l log",
  // This Mac on the controller
  noJobsYet: "No jobs yet",
  offersNoJobs: "This Mac offers no jobs yet.",
  selfNoPause: "This Mac offers no jobs yet, so there is nothing to pause.",
  selfEventsHeading: "This Mac's own events",
  // Jobs across every machine, from fresh reads
  noAnswerFor: (seconds: number) => `No answer ${seconds} s`,
  jobsRunningOn: (jobs: number, machines: number) => `${jobs} job${jobs === 1 ? "" : "s"} running on ${machines} machine${machines === 1 ? "" : "s"}`,
  noJobsRunning: "no jobs running",
  // A machine's state word
  reading: "reading...",
  ready: "Ready",
  running: (n: number) => (n === 1 ? "Running 1 job" : `Running ${n} jobs`),
  paused: "Paused",
  updating: "Updating",
  rollingBack: "Rolling back",
  updatingStep: (n: number, of: number) => `Updating ${n}/${of}`,
  needsYou: "Needs you",
  offline: "Offline",
  waiting: "Waiting",
  downloading: "Downloading",
  stopped: "Stopped",
  unknown: "Unknown",
  noAnswer: (seconds: number) => `No answer in ${seconds} s.`,
  // Its version
  upToDate: "up to date",
  available: (version: string) => `${version} available`,
  // The detail of the picked machine
  jobsHeading: "Jobs",
  jobRow: (name: string, kind: string, ago: string) => `${name}  ${kind}  ${ago}`,
  stepHeading: (what: string, to: string) => `${what}${to ? ` to ${to}` : ""}`,
  stepRow: (phase: string) => phase,
  checksReading: "Checks: reading...",
  checksPass: (n: number) => `Checks: all ${n} pass`,
  checksFail: (failed: number, n: number) => `Checks: ${failed} of ${n} fail`,
  checksNoDetail: "Type taskbox check at the box for each reason and fix.",
  checksAsker: (n: number) => (n === 1 ? "1 more fails as this account reads it. Root's check may pass." : `${n} more fail as this account reads them. Root's check may pass.`),
  next: (fix: string) => `Next: ${fix}`,
  // Messages under the detail
  checking: (box: string) => `Checking ${box}...`,
  readingReleases: (box: string) => `Reading the releases for ${box}. Press u again in a moment.`,
  isUpToDate: (box: string, version: string) => `${box} is up to date at ${version}.`,
  noReleases: (box: string) => `No release list from ${box}. Press r to read it again.`,
  isOffline: (box: string) => `${box} is offline. Press r to try again.`,
  // The questions
  askPause: (box: string) => `Pause ${box}? It takes no new jobs, and running jobs carry on. y/n`,
  askResume: (box: string) => `Resume ${box}? It takes jobs again. y/n`,
  askUpdate: (box: string, from: string, to: string) => `Update ${box} from ${from} to ${to}? y/n`,
  nothingDone: "Nothing done.",
  // Running a command on the screen, its lines as they come
  runHeading: (what: string, box: string) => `Running ${what} on ${box}...`,
  runFor: (seconds: number) => `Running for ${seconds} s.`,
  runQuiet: (seconds: number) => `No new line for ${seconds} s. It is still running. Esc goes back.`,
  runDone: "Done.",
  runFailed: (code: number) => `Finished with exit code ${code}.`,
  runLeft: (what: string) => `Stopped waiting for ${what}. Its answer is not shown.`,
  runNeedsTerminal: (what: string) => `${what} needs your password or Touch ID. It runs in the plain terminal.`,
  // Running a command in the plain terminal, then back
  runs: (command: string) => `taskbox ${command}`,
  mayAsk: "It may ask for your password or Touch ID here.",
  back: "Press any key to go back.",
  workspacesIntro: "Workspaces waiting for you, with their own keys. q comes back here.",
  // The log lines
  logHeading: (box: string) => `The last log lines on ${box}`,
  logNone: "No log lines.",
  // The keys
  keysList: "↑/↓ select  p pause  u update  c check  l log  r refresh  ? help  q quit",
  keysBox: "p pause  u update  c check  l log  r refresh  ? help  q quit",
  keysRun: "Esc back",
  keysNone: "? help  q quit",
  keysAsk: "y yes  n no",
  keysBack: "any key goes back",
  helpHeading: "Keys",
  helpPick: "↑/↓ or j/k  pick a box",
  help: [
    "p           pause the box, or resume it if paused. Asks first.",
    "u           update the box to its newest release. Shows the release and asks first.",
    "c           run taskbox check again",
    "l           the last log lines",
    "r           read everything again",
    "?           this help",
    "q, Ctrl-C   quit",
  ],
  helpWorkspaces: "w           workspaces waiting for you, with their own keys",
} as const;
