// Workspaces and screen access.
// Every line taskbox prints here lives in this folder. Edit the words; keep the ${...} parts.

export const workspaces = {
  // Signed from the controller
  workspaceNeedsSignature: (verb: string) => `taskbox workspace ${verb} needs an approver key's signature: run it from the controller.`,

  // taskbox workspace request
  requestSummary: "Asks for a workspace: --as AGENT, --size light, heavy or whole, and --why; --screen asks for a desktop session too. Your own Whole, signed: --size whole --why, no --as.",
  requestNeedsWhy: "workspace request needs --why TEXT",
  requestScreenNeedsAs: "--screen is for an agent's request, with --as",
  requestNeedsAs: "workspace request needs --as AGENT; the owner's own request, signed, is --size whole with no --as",
  requestUserNeedsOwn: "--user is for the owner's own Whole, with no --as",

  // taskbox workspace list
  listSummary: "Every workspace: agent, size, account, state and why.",
  listWatchText: "-w is for the text form; --json gives one answer",

  // taskbox workspace show
  showSummary: "One workspace: its state and why, the room it holds, and its agent's last words.",

  // taskbox workspace watch
  watchSummary: "Waits for a workspace to be ready, paused or ended, one line per change.",

  // taskbox workspace shell
  shellSummary: "The account a ready workspace runs as; the controller opens the shell there. With --screen: Screen Sharing to your own Whole, or a screen password for a coding tool's workspace.",

  // taskbox workspace screen
  screenSummary: "Drives a workspace's screen from the controller, by Screen Sharing as its account: shot saves a frame; move X Y; click X Y (--double); type TEXT; key COMBO.",
  screenArgs: "ID ACTION [ARG...]",
  idFirstWord: "the first word is the workspace's id, such as nova-3",
  screenOnController: "taskbox workspace screen runs on the controller, which reaches the box's Screen Sharing over Tailscale.",
  screenUsage: "shot; move X Y; click X Y, with --double for two; type TEXT; key COMBO, such as cmd+s or return",
  screenTakes: (usage: string) => `The screen takes: ${usage}.`,
  screenVerbTakes: (verb: string) => `${verb} takes X and Y, whole numbers from 0, in the frame's pixels.`,
  screenTypeTakes: "type takes one TEXT: printable characters, tabs and new lines, at most 500.",
  screenKeyTakes: "key takes one COMBO: a key such as return, tab, escape, left, f5 or a, with cmd+, shift+, alt+ or ctrl+ before it.",
  screenFrame: "a frame",
  screenMoved: (x: number, y: number) => `moved to ${x},${y}`,
  screenDouble: "double ",
  screenClicked: (double: string, x: number, y: number) => `${double}click at ${x},${y}`,
  screenTyped: (count: number) => `typed ${count} characters`,
  screenPressed: (combo: string) => `pressed ${combo}`,

  // taskbox workspace say
  saySummary: "The agent's words on its work; the answer says carry on, save or stop.",
  sayArgs: "ID TEXT",
  sayWordsFormat: "the words take letters, digits, spaces and plain punctuation, at most 100",
  sayDownsizedNeedsSaved: "--downsized goes with --saved",
  sayCanPauseBusy: "--can-pause and --busy don't go together",

  // taskbox workspace end
  endSummary: "Ends a workspace: the agent its own, or any, signed from the controller. Its files stay.",
  endedAlready: (name: string, state: string) => `${name} is ${state} already.`,
  endingAlready: (name: string) => `${name} is ending already: its processes are stopping.`,
  anApprover: "an approver",
  withdrawnText: (name: string, who: string) => `${name} withdrawn by ${who}.`,
  withdrawnEvent: (name: string, who: string) => `${name} withdrawn by ${who}`,
  filesStay: (user: string) => ` Its files stay in ${user}.`,
  endedText: (name: string, who: string, files: string) => `${name} ended by ${who}.${files}`,
  endedEvent: (name: string, who: string) => `${name} ended by ${who}`,
  endingText: (name: string, files: string) => `${name} is ending: its processes stop now.${files}`,
  endingEvent: (name: string, who: string) => `${name} ending, by ${who}`,

  // taskbox workspace approve
  approveSummary: "Approves a request, at the size asked or a smaller one, and with --screen the screen it asked for. Signed from the controller.",
  nothingToApprove: (name: string, state: string) => `${name} is ${state}, so there is nothing to approve.`,
  expiredNobody: (name: string, hours: number) => `${name} expired: nobody approved it within ${hours} h.`,
  approveAtAsked: (name: string, size: string) => `${name} asked for ${size}: it can be approved at that size or a smaller one.`,
  noScreenAsked: (name: string) => `${name} didn't ask for a screen, so none can be approved.`,
  noPoolAccountStart: "This box has no pool account, so no workspace can start.",
  approvedSmaller: (size: string, agent: string, asked: string) => ` as ${size} (${agent} asked for ${asked})`,
  withDesktop: ", with a screen: a desktop session as its account",
  withNoScreen: ", with no screen",
  approvedHow: (smaller: string, screen: string) => `${smaller}${screen}`,
  lastAgent: "its last agent",
  approvedClears: (last: string, user: string) => `; clears ${last}'s files in ${user} first`,
  approvedWhere: (user: string, clears: string) => ` in ${user}${clears}`,
  approvedPoolFull: ": every pool account is in use, so it waits for one",
  approvedText: (name: string, smaller: string, where: string) => `${name} approved${smaller}${where}. It starts when its room is free.`,
  approvedEvent: (name: string, smaller: string, by: string) => `${name} approved${smaller} by ${by}`,

  // taskbox workspace deny
  denySummary: "Says no to a request. Unsigned: a denial gives nobody anything.",
  denyNotRequest: (name: string, state: string) => `${name} is ${state}. Deny is for a request.`,
  reasonFormat: (max: number) => `A reason takes letters, digits, spaces and plain punctuation, at most ${max} characters.`,
  deniedText: (name: string, reason: string) => `${name} denied (unsigned)${reason}.`,
  deniedEvent: (name: string, reason: string) => `${name} denied, unsigned${reason}`,

  // taskbox workspace wind-down
  windDownSummary: "Asks the agent to save and pause, or to drop to Light (--to light). --now stops it now. Signed.",
  windDownToNow: "--to light and --now don't go together",

  // taskbox workspace resume
  resumeSummary: "Puts a paused workspace back in the queue at its size. Signed from the controller.",
  resumeNotPaused: (name: string, state: string) => `${name} is ${state}. Resume is for a paused workspace.`,
  resumesWhenFree: (name: string) => `${name} resumes when its room is free.`,
  resumedEvent: (name: string, by: string) => `${name} resumed by ${by}`,

  // taskbox workspace clear
  clearSummary: "Deletes the files of an agent's pool account, after a typed yes: at the box, or signed from the controller.",
  clearDid: "Ran workspace clear.",
  clearNeedsAdmin: "taskbox workspace clear is an admin's at the box, or signed from the controller.",
  clearNeedsBox: "taskbox workspace clear works at the box itself. Over SSH it does nothing.",

  // A workspace account opens a shell: why it is refused
  gateNoWorkspaces: "taskbox: this box has no workspaces yet, so this account opens no shell.",
  gateShut: "so this account opens no shell.",
  gateRecordUnreadable: (shut: string) => `taskbox's record of its workspace accounts can't be read, ${shut}`,
  gateNotWorkspaceAccount: (shut: string) => `This account isn't one of taskbox's workspace accounts, ${shut}`,
  gateFolderNotRoots: (shut: string) => `The workspaces state's folder isn't root's alone, ${shut}`,
  gateStateUnusable: (why: string, shut: string) => `The workspaces state can't be used (${why}), ${shut}`,
  gateBootUnreadable: (shut: string) => `The box's boot can't be read, ${shut}`,
  gateSessionOrOne: "taskbox: this account takes a session or one command, and nothing else.",
  gateRefused: (why: string) => `taskbox: ${why}`,
  gateProcessLimit: "taskbox: the account's process limit can't be lowered, so it opens no shell.",
  gatePriority: "taskbox: the account's priority can't be set to its size's, so it opens no shell.",

  // A workspace request, asked by an agent
  requestStateUnusable: `The box's workspaces state can't be used now, so nothing changed. taskbox check at the box says why.`,
  requestShape: "a workspace request names its agent, a size and why, and carries its claim key and a proof by it",
  requestNoncesUnusable: "The box's nonces can't be used now, so nothing changed. taskbox check at the box says why.",
  requestProofRefused: (first: string, rest: string) => `${first}${rest}. Nothing changed.`,
  notBoundToClaim: (name: string) => `${name} isn't bound to an agent's claim key, so only a signed step from the controller changes it.`,
  claimKeyRefused: (first: string, rest: string) => `${first}${rest}.`,

  // A workspace request: progress, end, connect and deny
  progressShape: "a progress names its workspace, its agent, words, a step or null, and whether it saved",
  endShape: "an end names its workspace and its agent",
  connectShape: "a connect names its workspace, its agent and a proof",
  denyShape: "a deny names its workspace and a reason, or none",

  // A screen for a workspace
  screenWhileReady: (name: string, state: string) => `${name} is ${state}: its screen works while it is ready or saving.`,
  screenNone: (name: string) => `${name} has no screen. An approver gives one with taskbox workspace approve ${name} --screen, when its request asks for one.`,
  screenNotPoolAccount: (name: string) => `${name}'s account isn't one of the box's pool accounts, so it gets no screen.`,
  screenSpoolUnreadable: "The agent account's spool can't be read, so no screen was given. taskbox check at the box says why.",
  screenNotOpened: (name: string, why: string) => `${name}'s screen couldn't be opened: ${why}.`,
  screenKeyNotKept: (name: string) => `${name}'s screen key couldn't be kept on the box. taskbox check at the box says why.`,
  screenOpenedEvent: (name: string, user: string, agent: string) => `${name}'s screen opened as ${user}, for its agent ${agent}`,
  screenOpens: (name: string, user: string) => `${name}'s screen opens as ${user}, with a password made for this connect.`,

  // Signed steps from the controller
  controllerUnsigned: "controller (unsigned)",
  approveTakes: "approve takes the workspace's id, --size and --screen",
  screenTakesNoValue: "--screen takes no value.",
  noWorkspace: (name: string) => `No workspace ${name}.`,
  sizeIs: "The size is light, heavy or whole.",
  pauseTakes: "pause takes the workspace's id, --to light or --now",
  toTakesLight: "--to takes light.",
  pauseToNow: "--to light and --now don't go together: one downsizes, the other stops it now.",
  nowTakesNoValue: "--now takes no value.",
  resumeTakes: "resume takes the workspace's id",
  endTakes: "end takes the workspace's id and --force",
  ownRequestIs: "the owner's own request is --size whole with --why, and may name --user",
  ownManyPeople: (count: number, people: string) => `The box has ${count} people: name the account with --user (${people}).`,
  ownNoPeople: "The box names no person in accounts.people, so the owner's own Whole has no account to run in.",
  ownNotPerson: (user: string) => `${user} isn't one of the box's people (accounts.people).`,
  clearTakes: "clear takes an agent's name",

  // Cancelling a workspace clear
  clearCanOnlyFinish: "It can only finish: the files moved aside are deleted, and the account's home is empty already.",

  // Check rows: workspaces
  gigabytes: (gb: string) => `${gb} GB`,
  workspacesStateUnreadable: "the workspaces state can't be read",
  sizeOverBudget: (size: string, held: string, budget: string, key: string) => `${size} holds ${held}, more than the box's VM budget of ${budget}, so it never starts. Lower workspaces.sizes.${key}.memoryGB in the settings repo`,
  sizeLine: (size: string, memory: string, cpus: number, atOnce: number) => `${size} ${memory} and ${cpus} CPUs, ${atOnce} at once`,
  workspaceHolding: (name: string, size: string, state: string) => `${name} (${size}) ${state}`,
  holdingRoom: (list: string) => `; holding room: ${list}`,
  waitingOrPaused: (count: number) => `; ${count} waiting or paused`,
  budgetDecides: (over: string) => ` (${over}: the budget decides)`,
  poolLine: (count: number, plural: string, sizes: string, over: string, now: string) => `${count} pool account${plural}; ${sizes}${over}${now}`,
  workspacesRowName: "Workspaces",

  // The workspace shell
  shellOnlyOwn: "Only taskbox's own commands work here, with plain words and quotes.",
  shellHere: (words: string) => `Here you can type: ${words}. Admin work is done at the box, as your admin user.`,
  shellUsageLine: (line: string, usage: string | undefined) => `${line} ${usage}`,
  shellType: (words: string) => `taskbox. Type ${words}, or exit.`,
  shellPrompt: "taskbox> ",

  // Approving a request: the signature folder
  checkerNotFolder: "isn't a folder",
  checkerNotOwn: "isn't the checker's own",
  checkerWritable: "can be written by others",
  checkerMissing: "is missing",
  checkerFolderBad: (bad: string) => `taskbox's folder for checking signatures ${bad}.`,

  // Approving a request: what is wrong with the signature
  approveNoKeyPinned: "No approver key is pinned on this box yet, so nothing can be approved.",
  signatureNotRead: "The signature isn't one taskbox reads.",
  signatureNotPresent: "The signature doesn't show its signer was present.",
  statementNotSigned: "The statement isn't signed by the approver key.",

  // Asking for a workspace: why the box says no
  noKeyCapital: (first: string, rest: string) => `${first}${rest}`,
  noAgentAccount: "This box names no agent account, so no agent can ask for a workspace.",
  noPoolAccounts: "This box has none of its pool accounts yet. As your admin user, type taskbox update.",
  noKey: "workspaces need an approver key on this box. An admin types taskbox key trust approver at the box.",
  clockUtc: (time: string) => `${time} UTC`,
  labelOf: (name: string, size: string) => `${name} (${size})`,
  agentNameFormat: "An agent's name is a-z and 0-9, starting with a letter, at most 16 characters.",
  agentIsApprover: (agent: string) => `An agent can't ask as ${agent}: an unsigned request never speaks for an approver or the box.`,
  sizesAre: (sizes: string) => `The size is ${sizes}.`,
  whyFormat: (max: number) => `The why takes letters, digits, spaces and plain punctuation, at most ${max} characters.`,
  requestsWait: (waiting: number, max: number) => `${waiting} requests already wait for an approver, at most ${max}. Ask again once one is decided.`,
  workspacesLive: (max: number) => `${max} workspaces are live on this box already.`,
  numbersUsed: "taskbox has used every workspace number on this box.",
  withScreen: " with a screen",
  requestAsks: (name: string, size: string, screen: string, until: string) => `${name} asks for ${size}${screen}. It expires at ${until} unless it is approved.`,
  requestEvent: (agent: string, label: string, why: string) => `${agent} asked for ${label}: ${why}`,

  // A workspace passes its memory cap
  capWords: (used: string, size: string, cap: string) => `memory ${used} GB of ${size}'s ${cap}`,
  capHighestPressure: (words: string) => `${words}, with macOS at its highest memory pressure`,
  capForMinute: (words: string) => `${words} for a minute`,
  capActText: (name: string, text: string) => `${name}: ${text}`,
  capAskedToSave: (name: string, text: string) => `${name} asked to save: ${text}`,

  // A claim: what is wrong with the proof
  claimCarriesProof: "a workspace request carries a proof by its claim key",
  claimNonceMoved: "the request's proof names a nonce that moved on: ask again",
  claimClock: "the request's proof is more than 5 minutes from the box's clock",
  claimNotByKey: "the request's proof isn't by the claim key it carries",
  claimNoProof: (workspace: string) => `${workspace} is bound to its agent's claim key, and this came with no proof of it`,
  claimProofUsed: (workspace: string) => `that proof for ${workspace} was used before`,
  claimProofClock: (workspace: string) => `that proof for ${workspace} is more than 5 minutes from the box's clock`,
  claimProofNotByKey: (workspace: string, action: string) => `that proof isn't by ${workspace}'s claim key, for ${action}`,

  // The claim key: where it is kept
  claimBoxNameFormat: "a box's name is a-z, 0-9 and dashes",
  claimFolderNotFolder: (dir: string) => `${dir} isn't a folder`,
  claimFolderNotUsers: (dir: string) => `${dir} isn't this user's`,
  claimNotAnAgent: "not an agent's name",

  // taskbox workspace clear: why nothing was cleared
  clearTypeAgent: "Type taskbox workspace clear and an agent's name, such as nova.",
  clearNoWorkspaces: "This box has no workspaces, so no agent has an account to clear.",
  clearStateUnreadable: (why: string) => `The workspaces state can't be read (${why}), so nothing was cleared.`,
  clearNoAccount: (agent: string) => `${agent} has no workspace account on this box. Nothing was cleared.`,
  clearRecordUnreadable: "taskbox's record of its workspace accounts can't be read, so nothing was cleared.",
  clearNotMade: (user: string) => `${user} isn't an account taskbox made, so nothing was cleared.`,
  clearNoGroup: (user: string) => `taskbox's record has no group for ${user}, so nothing was cleared.`,
  clearUidDiffers: (user: string) => `${user}'s user ID isn't the one taskbox recorded, so nothing was cleared.`,
  clearBusy: (name: string, state: string, user: string) => `${name} is ${state} in ${user}. End it or pause it first. Nothing was cleared.`,
  clearProcesses: (user: string, count: number | string) => `${user} still has ${count} processes. Nothing was cleared: the guard stops them within seconds once its workspace is closed.`,
  clearProcessesUnknown: (user: string) => `taskbox can't tell whether ${user} has processes left, so nothing was cleared.`,
  clearHomeNotOwn: (home: string, user: string, bug: string) => `${home} isn't ${user}'s own folder, so nothing was cleared. ${bug}`,
  clearSizeUnreadable: (home: string) => `The size of ${home} can't be read, so nothing was cleared.`,

  // taskbox workspace clear: the yes
  clearWarning: (size: string, agent: string, home: string) => `This deletes ${size} of ${agent}'s files in ${home}. They can't be got back.`,
  clearAsk: (size: string) => `Type yes ${size} to delete them: `,
  clearNothingCleared: "Nothing was cleared.",
  clearAccountChanged: "The account changed after the yes. Nothing was cleared.",
  clearFailed: (why: string, bug: string) => `${why}, so nothing was cleared. ${bug}`,

  // taskbox workspace clear: done
  clearLeftOver: (home: string, left: string, agent: string) => `${home} is empty again, at mode 700, but some of the old files couldn't be deleted yet: ${left}. Nobody but root can reach them. Type taskbox workspace clear ${agent} again to try once more.`,
  clearDone: (size: string, home: string, user: string) => `Cleared ${size}. ${home} is empty, ${user}'s own, at mode 700.`,

  // Sending a request to the box's guard
  waitingForGuard: "Waiting for the box's guard, which takes requests in turn.",
  requestLeftSpool: (id: string) => `The request (${id}) left the spool with no answer from the guard. taskbox events says whether it applied.`,
  requestNotRead: (id: string) => `The box's guard hasn't read the request (${id}), so it may be down. taskbox check at the box says why.`,

  // After a request: what the agent is told
  dutyReport: (name: string, minutes: number) => `Report with taskbox workspace progress ${name} "<words>" at least every ${minutes} minutes.`,
  dutyProgress: (name: string) => `When progress answers save, save, then type taskbox workspace progress ${name} "<what you saved>" --saved; when it answers downsize, drop to Light work, then add --downsized.`,
  dutyEnd: (name: string) => `Type taskbox workspace end ${name} when you're done, and CI has its room back.`,
  dutyFiles: "Files move through workspace connect or git: SFTP is off.",

  // taskbox workspace request: what is wrong
  claimAndProof: "--claim and --proof go together.",
  requestNeedsClaimKey: "A workspace request needs its agent's claim key, and this account can't keep one. Ask from the controller, which keeps it: taskbox workspace request --box NAME.",
  requestWholeSigned: "The owner's own Whole is signed with Touch ID: run taskbox workspace request --size whole --why TEXT from the controller.",
  requestNotSent: "The request wasn't sent.",

  // taskbox workspace request: what to do next
  nextWait: (name: string) => `taskbox workspace wait ${name} --for ready`,

  // taskbox workspace show and wait
  noWorkspaceList: (id: string) => `No workspace ${id} on this box. taskbox workspace list shows them.`,
  noWorkspaceHere: (id: string) => `No workspace ${id} on this box.`,
  workspaceLine: (id: string, line: string) => `${id}: ${line}`,
  waitStopped: (id: string) => `Stopped waiting. ${id} carries on. taskbox workspace wait ${id} waits again.`,
  waitTimeout: (id: string, state: string) => `${id} is ${state} at the timeout. taskbox workspace wait ${id} waits again.`,

  // A workspace's state, in words
  stateApproved: (size: string, asked: string) => `approved as ${size} (you asked for ${asked})`,
  stateDeniedReason: (reason: string) => `: ${reason}`,
  stateDenied: (reason: string) => `denied (unsigned)${reason}`,
  stateExpiredWhy: "nobody approved it in time",
  stateExpired: (why: string) => `expired: ${why}`,
  stateReady: (user: string | null, name: string) => `ready in ${user}. taskbox workspace connect ${name} works now.`,
  pausedByApprover: "by an approver",
  pausedByNamed: (by: string) => `(${by})`,
  statePausedBy: (by: string) => ` ${by}`,
  statePaused: (by: string) => `paused${by}`,
  statePausedStopped: (text: string) => `paused: stopped at once, ${text}`,
  statePausedLine: (word: string, unsaved: string) => `paused ${word}${unsaved}`,
  stateSavingLight: "saving: asked to drop to Light",
  stateSavingNoWord: "saving: no word from its agent",
  stateSavingMemory: "saving: over its memory",
  stateSavingApprover: "saving: an approver asked",
  stateReason: (state: string, reason: string) => `${state}: ${reason}`,
  stateBy: (state: string, by: string) => `${state} by ${by}`,
  stateApprovedAsked: (size: string, asked: string) => `approved as ${size} (asked for ${asked})`,

  // taskbox workspace progress
  progressNotTaken: "The box didn't take the progress, so save: CI gets the box back if the box can't hear you.",
  savedNotAsked: (name: string, state: string) => `${name} is ${state}. --saved answers a save the box asked for.`,
  savedAndPaused: (name: string) => `${name} saved and paused. CI has its room back.`,
  wordsFormat: (max: number) => `The words take letters, digits, spaces and plain punctuation, at most ${max} characters.`,
  stepFormat: "--step is N/M: whole numbers, N at most M.",
  stopState: (name: string, state: string) => `${name} is ${state}: stop.`,
  saveThenReport: (name: string) => `Save ${name}, then report with --saved.`,
  dropThenReport: (name: string) => `Drop ${name} to Light work, then report with --saved --downsized.`,
  notedFor: (name: string) => `Noted for ${name}. Carry on.`,
  wordInUse: "in use",

  // taskbox workspace connect
  connectWhileReady: (id: string, state: string) => `${id} is ${state}: connect works while it is ready or saving.`,
  connectOwnWhole: (id: string, user: string | null) => `${id} is the owner's own Whole, in ${user}: taskbox workspace connect ${id} --screen opens Screen Sharing to it.`,
  connectScreenAtBox: (id: string, user: string | null) => `${id} runs in ${user}, at the box's screen. From the controller, --screen opens Screen Sharing there; it asks ${user}'s password unless the controller's keychain holds it.`,
  connectNoScreenNow: (id: string) => `${id} has no screen open now: it needs an approver's approve --screen, and to be ready or saving.`,
  connectNoScreen: (id: string) => `${id} has no screen: its request didn't ask for one. taskbox workspace connect ${id} opens a shell.`,
  connectNotBound: (id: string) => `${id} isn't bound to an agent's claim key, so nobody connects to it this way.`,
  connectNoClaimHere: (id: string) => `${id} is bound to its agent's claim key, and none is kept here. Connect from where the request was made.`,
  connectPasswordUnread: (id: string) => `${id}'s screen password couldn't be read on the box. Connect again.`,
  connectShell: (id: string, user: string | null) => `${id} runs as ${user}. From the controller, taskbox workspace connect ${id} opens a shell there over Tailscale SSH.`,

  // Dropping a workspace to Light
  downsizeNotReady: (name: string, state: string) => `${name} is ${state}. --to light is for a ready workspace.`,
  downsizeAlready: (name: string) => `${name} is Light already.`,
  downsizeAsked: (agent: string, name: string, by: string) => `Asked ${agent} to drop ${name} to Light. CI gets the rest by ${by} at the latest.`,
  downsizeAskedEvent: (name: string) => `${name} asked to drop to Light, by an approver`,
  downsizeDone: (name: string) => `${name} dropped to Light; CI has the rest`,
  downsizeHeld: (name: string, agent: string) => `${name} held to Light: ${agent} didn't say it had dropped within the save time, so Light's caps hold it now`,
  downsizedNotAsked: (name: string, state: string) => `${name} is ${state}. --downsized answers a downsize the box asked for.`,
  downsizedNow: (name: string) => `${name} is Light now. CI has the rest of the box.`,

  // Workspace steps: no such workspace, not yours
  notYours: (name: string, agent: string, other: string | undefined) => `${name} is ${agent}'s. ${other} can't act on it.`,

  // Pausing a workspace
  pauseNothing: (name: string, state: string) => `${name} is ${state}, so there is nothing to pause.`,
  pauseNow: (name: string) => `${name} paused now, unsaved: its processes stop on the guard's next pass, and CI has its room back.`,
  pauseStoppedAtOnce: (name: string, text: string) => `${name} stopped at once: ${text}`,

  // Resuming a workspace
  resumeNotStopped: (name: string) => `${name} wasn't stopped for its memory.`,
  resumeFromQueue: (name: string) => `${name} was stopped before a restart, so it resumes from the queue.`,
  resumeContinues: (name: string) => `${name} continues where it stopped.`,
  resumeEvent: (name: string, by: string) => `${name} continued by ${by}`,

  // Connecting to a workspace
  connectWhileReadyDot: (name: string, state: string) => `${name} is ${state}: connect works while it is ready or saving.`,
  connectGate: (name: string, user: string | null) => `${name} runs as ${user}: its gate opens a session within a minute.`,
  connectClaimKey: (name: string) => `${name} is bound to its agent's claim key: type taskbox workspace connect ${name} from where that key lives, then connect within a minute.`,

  // Clearing an account's files: what is wrong
  handoverUsersNotRoots: (dir: string) => `${dir} isn't root's alone`,
  handoverClearedNotRoots: (dir: string) => `${dir} isn't root's folder at mode 700`,
  handoverHomeNotMade: (user: string) => `${user}'s home couldn't be made`,
  handoverHomeNotOwn: (user: string) => `${user}'s home isn't its own folder`,
  handoverHomeNotMoved: (user: string) => `${user}'s home couldn't be moved aside`,
  handoverHomeNotAgain: (user: string) => `${user}'s home couldn't be made again at mode 700`,

  // The workspaces hold on CI
  holdStateUnreadable: (why: string) => `CI is paused: the workspaces state can't be read (${why})`,
  holdStateNewer: (version: number) => `the workspaces state is from a newer taskbox (version ${version}), so every workspace stays closed`,
  holdApproved: (day: string) => `approved ${day}`,

  // A workspace is paused: in words
  pausedByRestart: "by a restart",
  pausedDiskFloor: "with the disk below the floor",
  pausedMemory: "for its memory",
  pausedNoWord: "with no word from its agent",
  pausedWorkspacesOff: "while workspaces were off",
  pausedBootUnread: "while the box couldn't read its boot",

  // taskbox workspace pause
  saveAsked: (agent: string, name: string, by: string) => `Asked ${agent} to save ${name} and pause. CI is back by ${by} at the latest.`,
  saveAskedEvent: (name: string) => `${name} asked to save, by an approver`,
  savingAlready: (name: string) => `${name} is saving already.`,
  pausedText: (name: string, word: string) => `${name} paused ${word}.`,
  unsaved: ", unsaved",
  pausedEvent: (name: string, word: string, unsaved: string) => `${name} paused ${word}${unsaved}`,

  // The box's own Whole
  givenClears: (agent: string, user: string) => `; clears ${agent}'s files in ${user} before it opens`,
  givenEvent: (name: string, user: string, clears: string) => `${name} given ${user}${clears}`,
  notPersonAccount: "That isn't a person account's name.",
  ownWholeLive: "The owner's own Whole is live on this box already: end it first.",
  wholeApproved: (name: string, user: string) => `${name} (Whole) approved in ${user}, the owner's own account. It starts once CI's jobs finish.`,
  wholeEvent: (name: string, user: string, by: string) => `${name} (Whole), the owner's own in ${user}, approved by ${by}`,

  // A workspace waits for its room
  nextAfter: (names: string) => `next after ${names}`,
  poolInUse: "every pool account is in use",
  hasWholeBox: (label: string) => `${label} has the whole box`,
  holdsRoom: (labels: string, verb: string) => `${labels} ${verb} room on the box`,
  atMostRuns: (max: number, size: string, names: string, verb: string) => `${max} ${size} at once is the most, and ${names} ${verb}`,
  sizeOverVmBudget: (size: string, need: string, budget: string) => `${size}'s ${need} is more than the box's VM budget of ${budget}`,
  workspacesHold: (held: string, budget: string) => `workspaces hold ${held} of the box's ${budget} already`,
  startingHeld: (label: string) => `${label} starting: its room is held, and CI's jobs in the way finish`,

  // A workspace starts
  readyOnlyFromStarting: (name: string, state: string) => `${name} is ${state}. It goes ready only from starting.`,
  accountHoldsFiles: (name: string) => `${name}'s account still holds another agent's files.`,
  isReady: (name: string) => `${name} is ready.`,
  readyEvent: (label: string, user: string | null) => `${label} ready in ${user}`,
  filesStayShort: (user: string) => `; its files stay in ${user}`,
  endedByEvent: (name: string, by: string, files: string) => `${name} ended by ${by}${files}`,
  couldntMakeReady: "taskbox couldn't make it ready",
  failedEvent: (name: string, why: string) => `${name} failed: ${why}`,

  // A request expires
  nobodyApproved: (hours: number) => `nobody approved it within ${hours} h`,
  expiredEvent: (name: string, why: string) => `${name} expired: ${why}`,
  approvalDidntStart: (hours: number) => `its approval didn't start within ${hours} h`,
  saveNoWord: (name: string, agent: string, mins: number) => `${name} asked to save: no word from ${agent} for ${mins} m`,
  restartPaused: (name: string, at: string) => `${name} paused by a restart at ${at}`,

  // A workspace opens a shell: why it doesn't
  stateStale: "The workspaces state is stale: the guard hasn't made a pass for 3 minutes.",
  isState: (name: string, state: string) => `${name} is ${state}.`,
  noWorkspaceOpen: (user: string) => `No workspace is open for ${user}.`,
  wentReadyBefore: (name: string) => `${name} went ready before the last restart.`,
  settingsUnreadableFloor: "The box's settings can't be read, so its free-disk floor isn't known.",
  diskUnreadable: "Free disk can't be read.",
  diskBelowFloor: (floor: number, name: string) => `Free disk is below the box's floor of ${floor} GB, so ${name} is closed.`,

  // Check rows: the workspaces' pf fence
  fenceNoInterfaces: "the box's interfaces couldn't be read, so the workspaces' pf rules weren't checked",
  fenceRulesUnread: "pf's workspaces rules couldn't be read",
  fenceNotLoaded: "the workspaces' pf rules didn't load",
  fenceUnreadBack: "pf's workspaces rules couldn't be read back",
  fenceReadBackDiffers: "the workspaces' pf rules read back differently from the ones loaded",
  fenceNoPool: "no pool account to fence",
  fenceBridgesAbove: (above: string, verb: string, last: string | undefined, them: string) => `${above} ${verb} above ${last}, so the fence's bridge rules don't cover ${them}`,
  fencePrefixes: (count: number, max: number) => `the box has ${count} prefixes of its own, more than the ${max} the fence holds`,
  fenceStatusUnread: "pf's status couldn't be read",
  fencePfOff: "pf is off, so the workspaces' rules do nothing",
  fenceAnchorsUnlisted: "pf's anchors couldn't be listed",
  fenceAnchorOrder: "pf doesn't list the workspaces' anchor before the Screen Sharing anchor",
  fencePoolOne: "the pool account",
  fencePoolMany: (count: number) => `${count} pool accounts`,
  fenceHolds: (pool: string) => `pf fences ${pool} from the LAN, the tailnet and the box's service ports, read back as loaded`,

  // A workspace waits for CI's jobs
  aJob: "a job",
  jobLeft: (name: string, left: number) => `${name} (at most ${left} m)`,
  waitingForJobs: (jobs: string) => `waiting for ${jobs}`,
  waitServiceUnread: "the service account's user ID can't be read",
  waitVmUnlisted: "a VM the loop doesn't list is still running",
  waitLastVm: "the last VM to stop",
  waitSlots: "the loop to say every slot is empty",
  waitVmsStop: "CI's VMs to stop",
  waitMemory: (jobs: string, used: string, budget: string, held: string) => `${jobs}: they use ${used}, and the box's ${budget} holds ${held} for workspaces`,
  screenSharingConnected: "Screen Sharing connected",
  busyCpu: (cpu: number) => `busy, ${cpu}% CPU`,
  startingNextPass: "starting on the next pass",

  // Event texts
  stateMovedAsideEvent: `The workspaces state couldn't be read, so it was moved aside and started again: every workspace is closed, and each pool account's files are cleared before its next agent.`,

  // A workspace's account
  itsAccount: "its account",
  notBoxPerson: (user: string) => `${user} isn't one of the box's people`,
  waitDiskAbove: "free disk above the box's floor",
  notPoolAccount: (user: string) => `${user} isn't one of the box's pool accounts`,
  clearingFiles: (user: string) => `clearing ${user}'s last agent's files`,
  processesToStop: (user: string) => `${user}'s processes to stop`,
  fenceWhy: (why: string) => `the fence: ${why}`,
  fenceNotProved: (user: string, why: string) => `the fence for ${user} isn't proved: ${why}`,
  proofCouldntRun: "the proof couldn't run",
  proofDone: "proved: the box's own addresses refused it, and the internet answered",

  // The fence's proof
  proofNoLan: "the box has no LAN address to prove the fence on",
  proofNoUdpRefusal: "taskbox's bun doesn't report a refused UDP try, so the fence can't be proved over UDP",
  proofListenerInTest: "a real listener off loopback inside a test",

  // The workspaces state: what is wrong with it
  stateNotOpened: "the state can't be opened as a plain file",
  stateNotRead: "the state can't be read",
  stateFieldMissing: "a workspace is missing a field",
  stateFieldBad: (field: string) => `a workspace's ${field} isn't one taskbox reads`,
  stateFlowsBad: (flows: string) => `a workspace's ${flows} isn't one taskbox reads`,
  stateRequestHasAccount: (name: unknown) => `${name} is a request with an account or an approval`,
  stateAccountMismatch: (name: unknown) => `${name}'s account doesn't match its state`,
  stateQueueMismatch: (name: unknown) => `${name}'s place in the queue doesn't match its state`,
  stateHoldMissing: (name: unknown) => `${name} holds room without a hold`,
  stateOpenNoBoot: (name: unknown) => `${name} is open with no boot`,
  stateSaveMismatch: (name: unknown) => `${name}'s save doesn't match its state`,
  stateKeyMissing: (key: string | undefined) => `the state is missing ${key}`,
  stateBootBad: "the state's boot or heartbeat isn't one taskbox reads",
  stateCountersBad: "the state's counters aren't ones taskbox reads",
  stateListBad: "the state's workspaces aren't a list taskbox reads",
  stateNameTwice: "two workspaces have one name",
  stateAccountTwice: "two workspaces keep one account",
  stateWholeBeside: "a Whole holds the box beside another workspace",
  stateAccountsBad: "the state's accounts aren't ones taskbox reads",
  stateAccountNotAgents: "a workspace's account isn't recorded as its agent's",
  stateFenceNoteBad: "the state's fence note isn't one taskbox reads",
  stateProofNoteBad: "the state's proof note isn't one taskbox reads",
  stateNotesBad: "the state's notes aren't ones taskbox reads",
  stateClaimKeyBad: "an account's claim key isn't one taskbox reads",
  stateClearsBad: "the state's clears aren't ones taskbox reads",
  stateNotParsed: "the state doesn't parse",
  stateNotObject: "the state isn't an object",
  stateNewer: (version: unknown) => `the state is version ${version}, from a newer taskbox. Type taskbox update.`,
  stateVersionBad: "the state's version isn't one taskbox reads",
  stateNotPlain: "the state isn't a plain file",
  stateNotRoots: "the state isn't root's",
  stateOthersWrite: "others can write the state",
  stateTooBig: "the state is too big",
  stateNotUtf8: "the state isn't UTF-8",
  stateWouldBeTooBig: "the workspaces state would be too big",
  stateReadBack: (back: string) => `the workspaces state would not read back: ${back}`,

  // Settings: workspace sizes
  sizeMaxAtOnceOver: (size: string, set: number, fits: number) => `${size}.maxAtOnce ${set} is more than the ${fits} that fit`,

  // A screen password and Screen Sharing's list
  screenKeyBadUser: "that isn't a pool account or a key taskbox makes",
  screenListUnread: "Screen Sharing's list of users can't be read",
  screenNotListed: (user: string) => `${user} couldn't be put on Screen Sharing's list`,
  screenPasswordNotSet: (user: string) => `${user}'s password for the screen couldn't be set`,
  screenKeyNotDeleted: (user: string, k: string) => `${user}'s ${k} couldn't be deleted`,
  screenPasswordTaken: (user: string) => `took ${user}'s screen password away`,
  screenTakenOff: (user: string) => `took ${user} off Screen Sharing's list`,
  screenNotTakenOff: (user: string) => `${user} couldn't be taken off Screen Sharing's list`,
  screenIdBad: "not a request's id",
  screenKeyNotMade: "not a key taskbox makes",
  screenFolderNot711: (dir: string) => `${dir} isn't root's at 711`,

  // taskbox workspace list and show
  listStateUnreadable: (why: string) => `The workspaces state can't be read: ${why}. Every workspace stays closed.`,
  listLastBeat: (at: string) => ` (its last was at ${at} UTC)`,
  listGuardBehind: (beat: string) => `The guard hasn't made a pass for 3 minutes${beat}, so every workspace stays closed.`,
  listNone: (state: string) => `No workspace is ${state}.`,
  listNoWorkspaces: "No workspaces on this box now.",
  listScreenColumn: "+screen?",
  showHeading: (name: string, line: string) => `${name}: ${line}.`,
  showAsked: (size: string) => ` (asked for ${size})`,
  showNotGivenYet: "not given yet",
  showAgent: (agent: string, size: string, asked: string, account: string) => `Agent ${agent}, ${size}${asked}, account ${account}.`,
  showWhy: (why: string) => `Why: ${why}`,
  showWaitingFor: (wait: string) => `Waiting for: ${wait}.`,
  showHolds: (memory: string, cpus: number) => `Holds ${memory} and ${cpus} CPUs of the VM budget.`,
  showHoldsWhole: "Holds the whole box: CI is paused for it.",
  showUsesOf: (size: string, memory: string, cpus: number) => ` of ${size}'s ${memory} and ${cpus}`,
  showUses: (memory: string, cpu: string, of: string, at: string) => `Uses ${memory} and ${cpu} CPUs${of}, at ${at} UTC.`,
  showAsksScreen: `Asks for a screen: a desktop session as its account, which only approve --screen gives.`,
  showHasScreen: (user: string) => `Has a screen: a desktop session as ${user} while it is ready or saving.`,
  showApproved: (day: string, by: string) => `Approved ${day} UTC by ${by}.`,
  showStep: (n: number, m: number) => ` (${n}/${m})`,
  showLastWord: (day: string, text: string, step: string) => `Last word, ${day} UTC: ${text}${step}`,
  showNoWord: (agent: string, minutes: number) => `No word from ${agent} for ${minutes} m.`,
  showSaveAsked: (at: string) => `Save asked at ${at}.`,

  // taskbox status: workspaces
  statusUsing: (memory: string, cpu: string) => `, using ${memory} and ${cpu} CPUs`,
  statusWorkspaces: "Workspaces:",
  statusWaitingFor: (why: string | null) => `, waiting for ${why}`,
  statusLine: (name: string, size: string, agent: string, line: string, use: string, waiting: string) => `  ${name} (${size}, ${agent}): ${line}${use}${waiting}`,
  statusLineAll: (p: string) => `Workspaces: ${p}`,
  statusUpdatesHeld: (line: string, until: string) => `Updates:   held by ${line} until ${until} UTC at the latest`,

  // taskbox workspace clear, signed from the controller
  signedClearTakes: "clear takes an agent's name, such as nova.",
  signedClearNoAccount: (agent: string) => `${agent} has no workspace account on this box. Nothing to clear.`,
  signedClearBusy: (name: string, state: string, user: string | null) => `${name} is ${state} in ${user}. End it first: its files are in use.`,
  signedClearAlready: (agent: string) => `${agent}'s files are being cleared already.`,
  signedClearTooMany: "Too many clears wait already. Try again in a minute.",
  signedClearNext: (agent: string, users: string) => `${agent}'s files in ${users} are cleared on the guard's next pass.`,
  signedClearEvent: (agent: string, users: string) => `${agent}'s files in ${users} to be cleared, by an approver`,
  signedClearDropped: (agent: string) => `${agent}'s clear was dropped: it has a workspace again, so its files are in use`,
  signedClearNotCleared: (agent: string, user: string, why: string) => `${agent}'s files in ${user} weren't cleared: ${why}`,
  signedClearLeft: (agent: string, user: string, count: number) => `some of ${agent}'s old files in ${user} are left for the next pass: ${count} folders`,
  theAccountIs: "the account is",
  theAccountsAre: "the accounts are",
  signedClearDone: (agent: string, users: string, are: string) => `${agent}'s files in ${users} cleared; ${are} free`,

  // The workspaces state: what the box says
  stateCantRead: (why: string) => `The workspaces state can't be read: ${why}.`,
  stateFromNewer: (version: number) => `The workspaces state is from a newer taskbox (version ${version}). Type taskbox update.`,

  // The workspaces state: writing it
  stateCantUse: (why: string) => `the workspaces state can't be used: ${why}`,
  stateNotWritten: (why: string) => `the workspaces state couldn't be written: ${why}`,

  // Help: what an option or argument is called
  valueAgent: "AGENT",
  valueSize: "SIZE",
  valueText: "TEXT",
  valueKey: "KEY",
  valueProof: "PROOF",
  valueAccount: "ACCOUNT",
  valueState: "STATE",
  valueId: "ID",

  // Sizes, in words
  sizeLight: "Light",
  sizeHeavy: "Heavy",
  sizeWhole: "Whole",

  // The fence's proof: the addresses it tries
  familyIPv4: "IPv4",
  familyIPv6: "IPv6",
  familyTailscale: "Tailscale",

  // Log lines
  workspaceEventNotWritten: (why: string) => `a workspace event couldn't be written: ${why}`,
  requestCouldntApply: (why: string) => `a workspace request couldn't apply: ${why}`,
  claimsNonceUnused: (why: string) => `the claims nonce couldn't be used: ${why}`,
  screenNotGiven: (why: string) => `a screen couldn't be given: ${why}`,
  screenKeyNotKeptLog: (why: string) => `a screen key couldn't be kept: ${why}`,
  capsLine: (line: string) => `workspace caps: ${line}`,
  processesNotStopped: (name: string) => `${name}'s processes didn't all stop`,
  processesStopped: (name: string) => `stopped ${name}'s processes`,
  stateMovedAside: (why: string, to: string) => `moved the workspaces state, which couldn't be read (${why}), to ${to}, and started again with every workspace closed`,
  bootStampUnread: "the boot stamp can't be read, so every workspace stays closed",
  diskBelowFloorNoOpen: "free disk is below the box's floor, so no workspace opens",
  placeholderNotMade: (name: string) => `${name}'s ~/Library/LaunchAgents placeholder couldn't be made`,
  clearNotStarted: (name: string, why: string) => `the clear of ${name} couldn't start: ${why}`,
  clearFiles: (why: string) => `its account's files couldn't be cleared: ${why}`,
  clearMoved: (name: string, workspace: string) => `${name}'s last agent's files moved where only root reads them; ${workspace} may start`,
  clearFoldersLeft: (count: number, plural: string) => `${count} folder${plural} couldn't be deleted; the next clear tries again`,
  oldFilesLeft: (user: string, count: number) => `${user}'s old files: ${count} folder(s) couldn't be deleted`,
  oldFilesDeleted: (user: string) => `${user}'s old files deleted`,
  proofUdpListen: (why: string) => `the guard couldn't listen on 127.0.0.1 for UDP: ${why}`,
  proofListen: (host: string, proto: string, why: string) => `the guard couldn't listen on ${host} for ${proto}: ${why}`,
  proofControlNoReach: (fam: string, proto: string) => `the control didn't reach the box's own ${fam} address over ${proto} as nobody, so the fence can't be proved`,
  proofReached: (user: string, fam: string, proto: string) => `${user} reached the box's own ${fam} address over ${proto}, so the fence isn't holding`,
  proofNotRefused: (user: string, fam: string, proto: string, code: number) => `${user}'s try at the box's own ${fam} address over ${proto} wasn't refused (exit ${code}), so the fence isn't proved`,
  proofControlGone: (fam: string, proto: string, user: string) => `the control didn't reach the box's own ${fam} address over ${proto} again after ${user}'s try, so its refusal can't be told from a closed port`,
  proofNoInternet: (user: string, fam: string, proto: string) => `${user} couldn't reach the internet over ${fam} ${proto}, so its workspace wouldn't work`,
} as const;
