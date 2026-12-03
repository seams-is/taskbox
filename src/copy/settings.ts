// Settings and confirm.
// Every line taskbox prints here lives in this folder. Edit the words; keep the ${...} parts.

export const settings = {
  // taskbox.json: accounts
  accountNameFormat: (field: string) => `accounts.${field} is one macOS short name: letters, digits, '.', '_' or '-', at most 32`,
  accountNameReserved: (field: string, v: string) => `accounts.${field} names ${v}, which macOS keeps for itself; pick another name`,
  taskboxJsonProblem: (line: string) => `taskbox.json: ${line}`,
  accountsShape: "accounts is an object: { \"service\": ..., \"agent\": ..., \"people\": [...], \"ssh\": [...], \"workspaces\": {...} }",
  accountsPeopleShape: "accounts.people is a list of names, or of { \"user\": ..., \"tailnet\": ... }, and may be empty",
  accountsPeopleTooMany: (most: number) => `accounts.people has at most ${most} names`,
  accountsPeopleEntryExtra: (i: number) => `accounts.people[${i}] has only "user" and "tailnet"`,
  accountsPeopleTailnet: (i: number) => `accounts.people[${i}].tailnet is a Tailscale login, such as pat@example.com`,
  accountsSshShape: "accounts.ssh is a list of names from accounts.people, and may be empty",
  accountsSshNotAName: "not a name",
  accountsSshNotPerson: (i: number, named: string) => `accounts.ssh[${i}] is ${named}, which isn't in accounts.people; name a person, spelled as in accounts.people`,
  accountsSshTwice: "accounts.ssh names someone twice",
  accountsWorkspacesShape: "accounts.workspaces is { \"pool\": ..., \"size\": ... }",
  accountsWorkspacesPoolFormat: "accounts.workspaces.pool is the start of a macOS short name: letters, digits, '.', '_' or '-', at most 31",
  accountsWorkspacesSize: (most: number) => `accounts.workspaces.size is a whole number from 1 to ${most}`,
  accountsNameTwice: (name: string) => `accounts names ${name} twice; each account has one role`,
  accountsNameSameAccount: (before: string, name: string) => `accounts names ${before} and ${name}, which macOS counts as one account`,
  accountsNameIsPoolName: (other: string, name: string) => `accounts names ${other}, which is a workspace account's name (${name}); pick another name, or another accounts.workspaces.pool`,

  // taskbox.json: old keys
  remoteUserRenamed: "taskbox.json: remoteUser is now accounts.agent",
  remoteUserDiffers: "taskbox.json: remoteUser and accounts.agent differ; keep accounts.agent and remove remoteUser",
  screenSharingUsersRenamed: "taskbox.json: screenSharingUsers is now accounts.people",
  screenSharingUsersDiffers: "taskbox.json: screenSharingUsers and accounts.people differ; keep accounts.people and remove screenSharingUsers",

  // taskbox.json: workspaces and the approver key
  approverKeyChangeNeedsKey: "taskbox.json: approverKeyChange names a new approver key, so approverKey is needed beside it",
  approverKeyNeedsAgent: "taskbox.json: approverKey turns workspaces on, and agents ask for a workspace as accounts.agent, so accounts.agent is needed too",

  // taskbox.json: approverKey
  approverKeyShape: "approverKey is one ssh public key line: its type (sk-ecdsa-sha2-nistp256@openssh.com, as taskbox approver makes) and its base64, with no comment",
  approverKeyNotSkKey: (shape: string, type: string) => `${shape}. Its base64 isn't a ${type} key`,
  approverKeyChangeShape: 'approverKeyChange is { "statement": ..., "signature": ... }, each base64url, as taskbox approver on the controller writes them',

  // box.json
  boxJsonDirNotRoots: (dir: string) => `${dir} isn't root's alone`,
  boxJsonUnreadable: "box.json can't be read",
  boxJsonNotPlain: "box.json isn't a plain file",
  boxJsonNotRoots: "box.json isn't root's alone",
  boxJsonNotObject: "box.json isn't an object",
  boxJsonNotJson: "box.json isn't JSON",
  boxJobSourceFix: "To keep or replace the job source, type taskbox connect github, or taskbox disconnect github to go without one.",

  // taskbox confirm: the box's trial after Screen Sharing
  confirmMoreLines: (left: number, plural: string) => `  (${left} more line${plural} of this change. Press return to see them.) `,
  confirmAdminWho: "an admin",
  confirmTrialDeclinedEvent: "An admin declined to put the box on trial, so it stays closed to VM starts while Screen Sharing is on.",
  confirmTrialLeftClosed: "Left closed. VMs start while Screen Sharing is off. At the box's screen, taskbox confirm puts it on trial; then 100 clean starts with Screen Sharing on lift it.",
  confirmTrialHeading: (id: string) => `${id}:`,
  confirmTrialAsk: "Type yes to put the box on trial: ",
  confirmNothingChanged: "Nothing changed.",
  confirmTrialOn: "On trial. VMs start with Screen Sharing on; 100 clean starts lift the restriction, and a loss at a start closes the box again.",
  confirmNotClosed: "The box isn't closed. Nothing changed.",
  confirmStaysClosed: (why: string) => `It stays closed: ${why}. Nothing changed.`,

  // taskbox confirm: the release keys
  confirmKeysLeftWaiting: "Left waiting: the box takes no update and starts no workspace until the release keys are checked here.",
  confirmKeysHeading: (id: string) => `${id}: the release keys this box pins. On the signing Mac, taskbox sign --fingerprint shows the same.`,
  confirmKeysAsk: `Type yes if that is a key taskbox sign --fingerprint shows: `,
  confirmKeysUnchecked: "Left waiting: the box takes no update and starts no workspace until each key is checked. If a key isn't yours, take taskbox off with taskbox remove.",
  confirmKeysChecked: "Checked: the box takes updates and starts workspaces from now on.",

  // taskbox confirm: not at the box's own screen
  confirmNotAtScreen: (screen: string) => `taskbox confirm works at the box's own screen, and ${screen}. Nothing changed.`,
  confirmNextAtBox: "Next: log in at the box as your admin user, open Terminal there and type taskbox confirm.",

  // taskbox confirm: the waiting changes
  confirmOnlyClosureShown: "only the box's own closure was shown",
  confirmNothingChangedShort: "nothing changed",
  confirmWaitingUnreadable: (why: string, outcome: string) => `The waiting changes can't be read (${why}), so ${outcome}. taskbox check says more.`,
  confirmNothingNamed: (refuse: string) => `Nothing named ${refuse} waits. Nothing changed.`,
  confirmNothingWaits: "Nothing waits for confirm. Nothing changed.",
  confirmItemLines: (count: number) => `, ${count} lines`,
  confirmItemHeading: (id: string, actor: string, lines: string) => `${id}, asked by ${actor}${lines}:`,
  confirmItemAsk: "Type yes to make this change, anything else to leave it: ",
  confirmItemLeftWaiting: (id: string) => `  Left waiting. taskbox confirm --refuse ${id} says no to it.`,
  confirmSettingsNotApplied: (why: string) => `The settings didn't apply: ${why}.`,
  confirmSettingsApplied: "The settings applied. taskbox settings show lists them.",
  confirmGuardNotYet: "The guard hasn't taken it yet: it applies once the guard runs. taskbox check says if it is down.",
  confirmRefusedOne: "Refused one change.",
  confirmConfirmed: (done: number, plural: string) => `Confirmed ${done} change${plural}.`,
  confirmListHeading: "What waits for your yes at the box's screen, each shown as the box sees it.",

  // taskbox settings: needs the controller
  settingsNeedsSignature: (what: string) => `taskbox ${what} needs an approver key's signature: run it from the controller, which signs it with Touch ID.`,

  // taskbox settings show
  settingsNoCommitInForce: (repo: string) => `No commit of ${repo} is in force yet.`,
  settingsNoRepo: "This box reads no settings repo yet: its settings are its install's taskbox.json.",
  settingsCommitOfRepo: (repo: string) => ` of ${repo}`,
  settingsCommitRead: (readAt: string) => `, read ${readAt} UTC`,
  settingsCommitInForce: (sha: string, repo: string, read: string) => `Settings commit ${sha}${repo} is in force${read}.`,
  settingsCommitNotUsedSha: (sha: string) => `Commit ${sha} isn't used: `,
  settingsCommitNotUsed: (notUsed: string, why: string) => `${notUsed}${why}.`,
  settingsWaitsForConfirm: "confirm at the box",
  settingsWaitsForApply: "settings apply from the controller",
  settingsWaiting: (sha: string, what: string, op: string) => `Commit ${sha} waits for ${what} (${op}):`,
  settingsFirstTier: "first tier",
  settingsSecondTier: "second tier",
  settingsNextConfirm: "Next: taskbox confirm, at the box.",
  settingsNextApply: (sha: string) => `Next: from the controller, taskbox settings apply ${sha}`,
  settingsNothingWaits: "Nothing waits.",
  settingsOriginOverlay: "the box overlay",
  settingsOriginRepo: "the settings repo",
  settingsOriginInstall: "the install",
  settingsPartHeldBack: ", part held back",
  settingsOrigin: (origin: string, held: string) => ` (${origin}${held})`,
  settingsRead: "Read the settings.",
  settingsNextConfirmCommand: "taskbox confirm",
  settingsNextApplyCommand: "taskbox settings apply",
  settingsShowSummary: "The settings in force, each key with where it came from, and a commit that waits.",

  // taskbox settings repo
  settingsRepoNeedsAdmin: "taskbox settings repo runs at the box as your admin user, or from the controller, signed.",
  settingsRepoNeedsAdminOrController: "taskbox settings repo runs at the box as your admin user, or from the controller while the box names none.",
  settingsRepoNamed: "Named the settings repo.",
  settingsNextShow: "taskbox settings show",
  settingsRepoSummary: "Names this box's settings repo, and proves the read.",

  // taskbox settings apply
  settingsApplySummary: "Applies a merged settings commit's guarded keys, signed with Touch ID; the first tier then waits for confirm.",

  // taskbox settings cancel
  settingsCancelSummary: "Drops a lasting change you asked for that waits for confirm at the box.",

  // taskbox.json: reading it
  taskboxJsonUnreadable: "taskbox.json can't be read",
  taskboxJsonNoProject: "taskbox.json has no project",
  taskboxJsonNoService: "taskbox.json has no accounts.service",
  projectNameBad: (project: string) => `not a project name: ${project}`,

  // taskbox confirm: the answer
  confirmAnswerShape: "a confirm names the change's id, the answer and the admin",
  confirmNotWaitingId: "that isn't a waiting change's id",
  confirmAnswerYesNo: "the answer is yes or no",
  confirmAdminUnreadable: "the admin's name isn't one taskbox reads",

  // taskbox confirm: applying it
  confirmWaitingUnreadableIn: (why: string) => `The waiting changes can't be read (${why}).`,
  confirmNothingWithId: "Nothing with that id waits for confirm.",
  confirmCantWrite: (why: string) => `It can't be written now (${why}), so nothing changed. It waits for another yes.`,
  confirmStillShows: (said: string, why: string) => `${said} It still shows in taskbox confirm (${why}): refuse it there.`,
  confirmSaidNo: "said no to",
  confirmAdminEvent: (verb: string, text: string) => `An admin at the box ${verb}: ${text}`,
  confirmSettingsNoCommit: "The waiting settings change names no commit, so nothing changed.",
  confirmSettingsConfirmed: "Confirmed: the guard applies it on its next tick.",
  confirmSettingsRefused: "Refused: it won't apply, and the rest of that commit stays in force.",
  confirmSettingsCommit: (sha: string) => `settings commit ${sha}.`,
  confirmSignerNothing: "The waiting signer change names nothing, so nothing changed.",
  confirmSignersConfirmed: "Confirmed: the guard settles the release signers on its next look.",
  confirmSignersRefused: "Refused: that change is dropped and never taken again, and the release signers stay as they are.",
  confirmSignerChange: "a release signer change",
  confirmApproverRefusedEvent: "refused at the box by an admin",
  confirmApproverRefused: "Refused: the approver keys stay as they were.",
  confirmNotApplied: (said: string) => `Not applied: ${said}`,
  confirmNotConfirmable: "That kind of change isn't one taskbox confirms, so nothing changed.",
  confirmLapsedWhy: "it waited 24 hours for confirm and lapsed",
  confirmLapsedEvent: (kind: string) => `A ${kind} waited 24 hours for confirm at the box and lapsed.`,

  // taskbox settings repo, asked by the controller
  repoCantRead: (repo: string, why: string) => `${repo} can't be read with the runner App: ${why}. On GitHub, add it to the runner App's repositories, then send it again.`,
  repoNowEvent: (repo: string) => `This box's settings repo is now ${repo}.`,
  repoNow: (repo: string) => `This box reads its settings from ${repo} now. The guard reads its head commit within a minute.`,
  repoTakesOne: "settings repo takes one repo, as ORG/REPO",
  repoNamedAlready: (named: string) => `This box's settings repo is ${named} already. Moving it is an admin's, at the box: taskbox settings repo ORG/REPO there.`,

  // taskbox settings apply, asked by the controller
  applyTakesOne: "settings apply takes one commit, its full 40-character SHA",

  // taskbox settings cancel, asked by the controller
  withdrawTakesOne: "withdraw takes one id of a change waiting for confirm",
  withdrawNothing: (id: string) => `Nothing with the id ${id} waits for confirm.`,
  withdrawEvent: (kind: string) => `An approver withdrew a ${kind} change that waited for confirm.`,
  withdrawWhy: "an approver withdrew it",
  withdrawnBy: "withdrawn by an approver",
  withdrawn: (kind: string, id: string) => `Withdrawn: the ${kind} change ${id} won't apply.`,

  // Cancelling a settings op
  settingsRevertHint: "A settings PR that reverts the commit puts it back.",
  settingsOpCancelledBy: (actor: string) => `the op was cancelled by ${actor}`,

  // Check rows: accounts
  accountsFix: "As your admin user, type taskbox update.",
  accountsServiceChanged: (service: string, inUse: string) => `taskbox.json names ${service} as the service account, but this box runs as ${inUse}. A new service account means a reinstall: at the box, as your admin user, type taskbox remove, then install again with ${service} in accounts.service`,
  accountsShellsUnlisted: "taskbox can't list the box's login shells",
  accountsShellNotAgent: (name: string, fix: string) => `${name} has taskbox's shell and isn't the agent. ${fix}`,
  accountsAgentInStaff: (agent: string) => `${agent} is in staff, as agents made before taskbox gave each its own group are`,
  accountsNotMade: (name: string) => `${name} isn't made yet; the next taskbox update makes it`,
  accountsPersonRemoved: (name: string) => `${name} is no longer in accounts.people, so it has no Screen Sharing or Tailscale SSH, and keeps its files. Delete it in System Settings, Users & Groups, if you want`,
  accountsNoAccount: "no account",
  accountsLoopRuns: (service: string, agent: string) => `${service} runs the loop; only ${agent} has taskbox's shell`,
  accountsRowName: "Accounts",

  // Check rows: Tailscale SSH for people
  sshAnyUser: "a rule lets any user in",
  sshLetInUnnamed: (who: string) => `${who} is let in, and the settings name nobody by that name`,
  sshModesAnd: " and ",
  sshLetInBy: (who: string, modes: string, should: string) => `${who} is let in by ${modes}, where the settings say ${should} alone`,
  sshNotLetIn: (who: string) => `${who} isn't let in`,
  sshOnlyService: "only the service account can read the tailnet's rules for this box",
  sshCantSeeRules: "taskbox can't see the tailnet's SSH rules for this box, so it can't compare them with the settings. On the controller, type taskbox policy show --box all, and check what you pasted",
  sshOwnerRefused: (refuse: string) => `${refuse}. As your admin user, type taskbox update`,
  sshRulesDiffer: (diff: string) => `the tailnet's rules for this box differ from the settings (${diff}): on the controller, type taskbox policy show --box all, then paste it`,
  sshRulesSame: "the tailnet's SSH rules for this box are the settings'",
  sshTailnetPolicyRow: "Tailnet policy",

  // Check rows: settings in force
  settingsOpUnreadable: (why: string) => `the settings op's state can't be read (${why}). As your admin user, type taskbox update`,
  settingsInForceUnreadable: (why: string) => `the settings in force can't be read (${why}). As your admin user, type taskbox update`,
  settingsRowCommit: (sha: string, of: string) => `commit ${sha}${of} is in force`,
  settingsRowNoCommit: "no settings commit is in force yet",
  settingsRowNotUsed: (sha: string, why: string, first: string, rest: string) => `settings commit ${sha} isn't used: ${why}. ${first}${rest}. A settings PR puts it right`,
  settingsRowProblem: (why: string, first: string, rest: string) => `${why}. ${first}${rest}`,
  settingsRowNextConfirm: "taskbox confirm at the box",
  settingsRowNextApply: (sha: string) => `from the controller, taskbox settings apply ${sha}`,
  settingsRowWaits: (sha: string, n: number, plural: string, paths: string, next: string) => `settings commit ${sha} waits with ${n} guarded change${plural} (${paths}): ${next}`,
  settingsRowNoneRead: "no settings commit has been read yet",
  settingsRowStale: (now: string, hours: number) => `${now}, but the settings repo hasn't been read for ${hours} hours. taskbox logs --from guard says why`,
  settingsRowUnknownKeys: (now: string, keys: string) => `${now}. It names keys this release doesn't know, passed over: ${keys}`,
  settingsRowName: "Settings",

  // Check rows: the box overlay
  overlayPassedOver: (keys: string) => `passed over, since a box's overlay may hold only box keys: ${keys}`,
  overlayPassedFirst: (first: string, rest: string) => `. ${first}${rest}`,
  overlaySetAside: (problem: string, passed: string) => `this box's overlay is set aside, and the product settings are used: ${problem}${passed}`,
  overlaySets: (keys: string) => `this box's overlay sets ${keys}`,
  overlayNone: "none: every setting is the product file's",

  // Check rows: the settings repo's rules
  repoNone: "this box reads no settings repo yet",
  repoKeeperUnreachable: "the GitHub key keeper can't be reached by this user: run taskbox check as your admin user",
  repoRulesUnknown: (why: string) => `unknown: ${why}`,
  repoRulesCantRead: (page: string) => `unknown: the runner App can't read the settings repo's rulesets. Check them at ${page}`,
  repoRulesPullOnly: (repo: string) => `${repo}'s default branch takes changes only by pull request`,
  repoRulesPushes: (page: string) => `the settings repo's default branch takes direct pushes: a ruleset stops that. ${page}`,

  // Check rows: temporary admin SSH
  adminSshNone: "no temporary admin SSH is set",
  adminSshWindow: (line: string) => `${line}. A settings PR that takes adminSsh out ends it sooner`,
  adminSshEndedRoot: (user: string, until: string) => `the temporary admin SSH for ${user} ended at ${until}; only root and the service account can read whether the tailnet still lets it in`,
  adminSshEndedCantSee: (user: string, until: string) => `the temporary admin SSH for ${user} ended at ${until}; taskbox can't see the tailnet's SSH rules to say it has gone`,
  adminSshEndedStillIn: (user: string, until: string) => `the temporary admin SSH for ${user} ended at ${until}, and the tailnet still lets it in: on the controller, type taskbox policy show --box all, then paste it`,
  adminSshEndedGone: (user: string, until: string) => `the temporary admin SSH for ${user} ended at ${until}, and the tailnet's rules no longer let it in`,
  adminSshRow: "Temporary admin SSH",
  overlayRow: "Box overlay",
  repoRulesRow: "Settings repo rules",
  adminSshMayReach: (login: string) => `${login} may reach`,
  adminSshOpenTo: "open to",
  adminSshWindowLine: (who: string, user: string, until: string) => `${who} admin user ${user} by Tailscale SSH until ${until}`,

  // taskbox.json: accounts and the tailnet tag
  accountsObject: "taskbox.json: accounts names the box's accounts: { \"service\": ..., \"agent\": ..., \"people\": [...] }",
  tailnetTagFormat: "taskbox.json: tailnetTag is tag:taskbox, or tag:taskbox- then lowercase letters and digits, such as tag:taskbox-studio",

  // taskbox.json: adminSsh
  adminSshShape: "adminSsh is { login, user, until }",
  adminSshNoSetting: (key: string) => `adminSsh has no setting ${key}`,
  adminSshLogin: "adminSsh.login is one person's Tailscale login, such as pat@example.com: never a tag, an autogroup or an agent's",
  adminSshUser: "adminSsh.user is that person's admin user on the box",
  adminSshUserRole: "adminSsh.user is an admin, never an account taskbox gives a role: the agent, the service, a person or a workspace",
  adminSshUntil: "adminSsh.until is a time in UTC, such as 2026-12-01T18:00:00Z",
  adminSshUntilPast: (until: string) => `adminSsh.until, ${until}, is past: a window opens only into the future`,
  adminSshUntilFar: "adminSsh.until is at most 30 days off: it is temporary",

  // taskbox.json: away
  awayObject: "taskbox.json: away is an object",
  awayPublicAddress: (sources: string) => `taskbox.json: away.publicAddress is one or two of ${sources}`,
  awayRestartPlan: (plans: string) => `taskbox.json: away.restartPlan is one of ${plans}`,
  awayKvm: 'taskbox.json: away.kvm is { "tailnetName": the KVM\'s name in the tailnet, "tag": "tag:..." }',
  awayNoSetting: (key: string) => `taskbox.json: away has no setting ${key} that this release reads, so it is passed over`,
  awayRange: (key: string, low: number, high: number) => `taskbox.json: away.${key} is ${low} to ${high}`,

  // Check rows: settings
  checkNoRepo: "Settings: this box reads no settings repo yet. taskbox settings repo ORG/REPO names it.",
  checkNotUsedSha: (sha: string) => `commit ${sha} isn't used: `,
  checkNotUsed: (used: string, why: string) => `Settings: ${used}${why}.`,
  checkWaitsApply: (sha: string) => `taskbox settings apply ${sha} from the controller`,
  checkWaits: (sha: string, next: string) => `Settings: commit ${sha} waits for ${next}.`,
  checkInForce: (sha: string, of: string) => `Settings: commit ${sha}${of} is in force, and the head was read just now.`,
  checkNotReadYet: "Settings: the guard hasn't read the settings repo yet. It reads it on its next pass; taskbox check says if the guard is down.",

  // The settings repo's commit: what is wrong with it
  commitDocOver: (name: string, kb: number) => `${name} is over ${kb} KB`,
  commitDocNotJson: (name: string, why: string) => `${name} isn't JSON taskbox reads: ${why}`,
  commitDocNotObject: (name: string) => `${name} isn't a JSON object`,
  commitNoTaskboxJson: "the settings repo has no taskbox.json",
  commitWith: (name: string, why: string) => `with ${name}, ${why}`,
  inForceNotPassing: (sha: string) => `the settings in force (${sha}) don't pass this release's checks`,
  withBoxJson: "with box.json, ",

  // taskbox.json: runnerApp
  runnerAppShape: "taskbox.json: runnerApp is the runner App's appId and app",
  runnerAppNoSetting: (key: string) => `taskbox.json: runnerApp has no setting ${key}`,
  runnerAppId: "taskbox.json: runnerApp.appId is the runner App's ID",
  runnerAppSlug: "taskbox.json: runnerApp.app is the runner App's slug",
  runnerAppTwoApps: "taskbox.json: the runner App and the job source App are two Apps",

  // taskbox.json: the box's own settings
  noAppIdYet: "taskbox.json has no App ID yet",
  orgName: "taskbox.json: org is a GitHub organisation's name",
  repoName: "taskbox.json: repo is the name of taskbox's repo in org",
  releaseRepoName: "taskbox.json: releaseRepo is the name of the repo in org that v2 releases come from",
  publicRepoName: "taskbox.json: publicRepo is the public repo v3 releases come from, as org/name",
  jobsFromName: "taskbox.json: jobsFrom is one repo, as org/name",
  projectName: "taskbox.json: project is a short name in lower case, such as app",
  previousLabelPrefix: (prefix: string) => `taskbox.json: previousLabelPrefix is an earlier install's launchd label prefix, never ${prefix}`,
  slotsStays: "taskbox.json: slots stays 1, since v2.1.1's update refuses anything else. vmsAtOnce is how many VMs run at once",
  vmsAtOnce: (max: number) => `taskbox.json: vmsAtOnce is how many VMs may run at once, 1 to ${max}; vmsAtMost takes up to 6`,
  imagePinned: "taskbox.json: image is pinned by digest, as host/repo@sha256:<64 hex>",
  jobTimeoutMinutes: "taskbox.json: jobTimeoutMinutes is whole minutes, 5 to 300",
  linuxKind: "taskbox.json: linux is the Linux kind's settings",
  eachKindLabel: "taskbox.json: each kind has its own label",
  eachKindImage: "taskbox.json: each kind has its own image",
  labelsDiffer: "taskbox.json: every label and merge label is different",
  settingsRepoName: "taskbox.json: settingsRepo is this box's settings repo, as owner/name",
  turnIdleMinutes: "taskbox.json: turnIdleMinutes is 1 to 60",
  quietTurnMinutes: "taskbox.json: quietTurnMinutes is turnIdleMinutes to 240",
  engineOneOf: (engines: string) => `taskbox.json: engine is one of ${engines}`,
  actionsAppId: "taskbox.json: actionsAppId is the second App's ID, never the first's",
  kindSetByTaskbox: (others: string) => `taskbox.json: kind is set by taskbox, never in the file, and so are ${others}`,
  taskboxJsonWhy: (why: string) => `taskbox.json: ${why}`,
  tailscaleTun: "taskbox.json: tailscaleTun is a utun name, such as utun99",

  // taskbox.json: settings that are gone
  holdShareGone: (key: string) => `taskbox.json: ${key} is gone: hold and share went in v2.2.0, and jobs share the box all the time`,
  softnetBlockGone: "taskbox.json: softnetBlock is gone: every VM is blocked from the box, its public address and the tailnet already",
  noVMWhileLoggedInGone: "taskbox.json: noVMWhileLoggedIn is gone: the box shares itself with jobs",

  // A guarded setting: why it needs an approver
  whyLoopRunner: "who runs the loop",
  whyAgentShell: "who has taskbox's shell and the tailnet's accept rules",
  whySshReach: "who reaches the box by Tailscale SSH",
  whyBoxReach: "who reaches the box",
  whyPoolCount: "how many pool accounts exist",
  whyTailnetRules: "which of the tailnet's rules reach the box",
  whyAdminSsh: "who reaches an admin user by Tailscale SSH",
  whyScreenSharing: "who reaches the box by Screen Sharing",
  whyWorkflows: "which workflows reach the box's runners",
  whyJobsFrom: "whose jobs the box runs",
  whyOrg: "the organisation the box trusts",
  whyApp: "the App the box trusts",
  whyJobSource: "the App and repos the box reads jobs from",
  whySettingsFrom: "where the box's settings come from",
  whyCodeFrom: "where the box's code comes from",
  whySignature: "whose signature the box trusts",
  whyPfProven: "lets VMs start with Screen Sharing on whatever the guard's rules did",
  whyInstallsByItself: "what installs by itself",
  whyWorkspacesMore: "gives workspaces more of the box",
  whyAlarm: "could silence an alarm",
  whyTimesInstall: "times what installs by itself",
  whyDiskFree: "the box's own room; at 0 the disk can fill",
  whyDiskRoom: "the box's own room",
  whyVmLife: "how long a VM may live",
  whyJobStart: "what every job starts with",
  whyMacImage: "what every macOS job VM boots",
  whyLinuxImage: "what every Linux job VM boots",
  notASettingsPath: (path: string) => `${path} isn't a settings path`,

  // The settings in force: what is wrong with them
  shaBad: "not a commit's SHA",
  validatedNotRead: "it isn't a validated commit taskbox reads",
  filesNotObjects: "its files aren't objects",
  notesNotRead: "its notes aren't ones taskbox reads",
  inForceNotRead: "it isn't settings in force taskbox reads",
  settingsNotRead: "its settings aren't ones taskbox reads",
  overlayNoteBad: "its overlay note isn't a short line",
  stateNotRead: "it isn't a settings state taskbox reads",
  stateRepoBad: "its repo isn't one",
  stateHeadBad: "its head isn't one taskbox reads",
  stateInUseBad: "its commit in use isn't a SHA",
  stateProblemBad: "its problem isn't one taskbox reads",
  stateWaitsBad: "what waits isn't one taskbox reads",
  stateConfirmationsBad: "its confirmations aren't ones taskbox reads",
  stateReadNowBad: "its readNow isn't true or false",
  statePassedBad: "its passed commit isn't a SHA",
  stateDeferredBad: "what is deferred isn't one taskbox reads",
  inForceReadBack: (back: string) => `the settings in force would not read back: ${back}`,
  stateReadBack: (back: string) => `the settings state would not read back: ${back}`,

  // taskbox.json: keys
  keysShape: (max: number) => `taskbox.json: keys is { "maxAgeDays": 0 to ${max} }, 0 for no limit`,

  // taskbox.json: kinds
  noLinuxKind: "taskbox.json has no linux kind",
  kindLabel: (where: string) => `taskbox.json: ${where}label is a label of letters, digits, . _ and -, never one every runner has`,
  kindImage: (where: string) => `taskbox.json: ${where}image is pinned by digest, as host/repo@sha256:<64 hex>`,
  kindVmCpus: (where: string) => `taskbox.json: ${where}vmCpus is 1 to 8`,
  kindVmMemory: (where: string) => `taskbox.json: ${where}vmMemoryMB is 4096 to 24576`,
  kindMergeLabel: (where: string) => `taskbox.json: ${where}mergeLabel is a label of letters, digits, . _ and -, never one every runner has`,
  kindImageGB: (where: string) => `taskbox.json: ${where}imageGB is 0 to 500`,
  kindImageName: (where: string) => `taskbox.json: ${where}imageName is up to 80 printable characters`,
  kindLabels: (where: string) => `taskbox.json: ${where}labels is 1 to 8 labels, letters, digits, . _ and -`,
  kindLabelsEveryRunner: (where: string) => `taskbox.json: ${where}labels names a label every runner has, such as self-hosted`,
  kindLabelsTwice: (where: string) => `taskbox.json: ${where}labels names a label twice`,
  kindLabelsStartWith: (where: string) => `taskbox.json: ${where}labels starts with ${where}label`,
  kindLabelsInclude: (where: string) => `taskbox.json: ${where}labels includes ${where}mergeLabel`,
  kindsShareLabel: "taskbox.json: no two kinds share a label",
  sizesShareLabel: "taskbox.json: no label is in two sizes, and no two kinds share a label",

  // taskbox.json: the box's room
  boxKeepsGB: "taskbox.json: boxKeepsGB is what the box keeps for itself and its users, 4 to 512",
  vmsAtMost: (max: number) => `taskbox.json: vmsAtMost is the most VMs at once, 1 to ${max}`,
  cpuBudget: "taskbox.json: cpuBudget is the most vCPUs across the VMs, 1 to 256",
  maxAtOnce: (where: string, max: number) => `taskbox.json: ${where}maxAtOnce is 1 to ${max}`,

  // taskbox.json: sizes
  sizesList: (where: string, max: number) => `taskbox.json: ${where}sizes is a list of at most ${max} sizes`,
  sizesKeys: (where: string, keys: string) => `taskbox.json: each of ${where}sizes has only ${keys}`,
  sizesName: (where: string, size: string) => `taskbox.json: each of ${where}sizes has its own short name in lower case, never ${size}`,
  sizeLabels: (where: string, name: string) => `taskbox.json: ${where}sizes ${name} has 1 to 8 labels, letters, digits, . _ and -`,
  sizeLabelsEveryRunner: (where: string, name: string) => `taskbox.json: ${where}sizes ${name} names a label every runner has, such as self-hosted`,
  sizeVmCpus: (where: string, name: string) => `taskbox.json: ${where}sizes ${name} vmCpus is 1 to 8`,
  sizeVmMemory: (where: string, name: string) => `taskbox.json: ${where}sizes ${name} vmMemoryMB is 4096 to 24576`,
  sizeMaxAtOnce: (where: string, name: string, max: number) => `taskbox.json: ${where}sizes ${name} maxAtOnce is 1 to ${max}`,
  warmSize: (where: string, size: string) => `taskbox.json: ${where}warmSize names one of its sizes, or ${size}`,

  // Settings commit: what confirm shows
  confirmShowsHeading: (sha: string, repo: string) => `Settings commit ${sha} from ${repo}:`,
  confirmTooBigChange: (path: string, chars: number, max: number) => `its change to ${path} takes ${chars} characters to say, and confirm shows a change of at most ${max} whole. Make that change in smaller commits`,
  confirmTooManyLines: (n: number, max: number) => `its guarded changes take ${n} lines to show, and confirm shows at most ${max}. Make them in smaller commits`,

  // Settings commit: a newer one came first
  newerCameFirst: (sha: string) => `a newer settings commit, ${sha}, came first`,

  // Settings commit: applied
  commitAppliedLog: (sha: string) => `settings: commit ${sha} applied`,
  commitAppliedKeys: (keys: string) => `: ${keys}`,
  commitAppliedNothingNew: ", with nothing new",
  commitAppliedHeld: (count: number) => `; ${count} guarded held back`,
  commitApplied: (sha: string, keys: string, held: string) => `Settings commit ${sha} applied${keys}${held}.`,

  // Settings commit: waits
  changesWaitConfirm: (count: number, plural: string) => `${count} guarded change${plural}: taskbox confirm at the box`,
  changesWaitApply: (count: number, plural: string, sha: string) => `${count} guarded change${plural}: taskbox settings apply ${sha}`,
  nextSettingsApply: (sha: string) => `taskbox settings apply ${sha}`,
  commitWaits: (sha: string, count: number, plural: string, paths: string, next: string) => `Settings commit ${sha} changes ${count} guarded key${plural} (${paths}): ${next}.`,
  settingsApplyWord: "settings apply",
  commitWaitsLog: (sha: string, word: string) => `settings: commit ${sha} waits for ${word}`,

  // Settings commit: deferred to the update window
  deferredDropped: (sha: string) => `settings: the deferred commit ${sha} was dropped`,
  deferredWaitingUntil: (until: string) => `waiting for ${until}`,
  deferredPausing: "pausing, then waiting for running jobs",
  deferredDrainFailed: (sha: string, why: string) => `settings: the drain for ${sha} couldn't start: ${why}`,
  deferredApplied: (sha: string) => `settings: commit ${sha} applied after its window and drain`,

  // Settings commit: not used
  commitNotValid: (sha: string, why: string) => `commit ${sha} isn't valid: ${why}`,
  commitNotUsed: (sha: string, why: string) => `Settings commit ${sha} isn't used: ${why}`,

  // The settings repo
  stateUnreadable: (why: string) => `the settings state can't be read: ${why}`,
  repoUnknown: "this box doesn't know its settings repo: name it with taskbox settings repo ORG/REPO",
  runnerReposUnreadable: (why: string) => `the runner App's repos can't be read: ${why}`,
  runnerReposSeveral: (repos: string) => `the runner App holds several repos (${repos}): name this box's settings repo with taskbox settings repo ORG/REPO`,
  repoFound: (repo: string) => `This box's settings repo is ${repo}, the one repo the runner App holds.`,
  repoUnreadable: (why: string) => `the settings repo can't be read: ${why}`,
  macNameNotTailnet: "this Mac's name isn't one a box can have in the tailnet",

  // Settings commit: lapsed
  lapsedWhy: "it waited 24 hours for confirm at the box and lapsed",
  lapsedEvent: (sha: string) => `Settings commit ${sha} waited 24 hours for confirm at the box and lapsed; a newer commit asks again.`,

  // taskbox settings apply: what the box says
  applyNothingWaits: (sha: string) => `Nothing from settings commit ${sha} waits for settings apply. taskbox settings show --pending says what does.`,
  applyWaitsAlready: (sha: string) => `Settings commit ${sha} waits for confirm at the box already: taskbox confirm there.`,
  applyCantRead: (sha: string) => `Settings commit ${sha} can't be read on the box. The guard reads it again within the hour.`,
  applyApproverApplied: (sha: string, paths: string) => `Settings commit ${sha}: an approver applied ${paths}.`,
  applyApprovedWindow: "Approved; it applies in the update window, after a drain:",
  applyAppliedText: (lead: string, sha: string, paths: string) => `${lead} settings commit ${sha}: ${paths}.`,
  applyTooManyWait: "The change couldn't wait for confirm: too many wait already. Type taskbox confirm at the box.",
  applyFirstTierWait: (count: number, plural: string) => `${count} first-tier change${plural}: taskbox confirm at the box`,
  applyAppliedThrough: (paths: string) => `Applied ${paths}. `,
  applyWaitText: (through: string, paths: string, plural: string) => `${through}${paths} wait${plural} for confirm at the box: taskbox confirm there.`,
  applyApplied: "Applied",

  // taskbox confirm: a settings commit
  confirmRefusedBy: (by: string) => `refused at the box by ${by}`,
  confirmRefusedGuarded: (sha: string) => `Settings commit ${sha}'s guarded changes were refused at the box; the rest stays in force.`,
  confirmCantBeRead: "it can't be read",
  confirmCantApply: (sha: string, why: string | undefined) => `commit ${sha} can't apply: ${why}`,
  confirmItCantApply: (why: string | undefined) => `it can't apply: ${why}`,
  confirmChangedAgainst: (sha: string) => `commit ${sha} changed against the settings in force after confirm showed it`,
  confirmChangedSince: (sha: string) => `Settings commit ${sha} changes something other than confirm showed, since the settings in force moved. Nothing applied; taskbox confirm asks again.`,
  confirmConfirmedApplied: (sha: string, paths: string) => `Settings commit ${sha}: confirmed at the box, ${paths} applied.`,
  confirmPassedOver: (sha: string, why: string) => `Settings commit ${sha}'s guarded changes are passed over: ${why}`,

  // taskbox.json: sources
  sourcesList: "taskbox.json: sources is a list of one job source, for now",
  sourceObject: "taskbox.json: each source is an object",
  sourceType: "taskbox.json: a source's type is github-actions or none",
  sourceAppId: "taskbox.json: a github-actions source's appId is its own read-only App's ID, never the first App's",
  sourceReposJobsFrom: "taskbox.json: a github-actions source's repos is jobsFrom",
  sourceReposNamesJobsFrom: "taskbox.json: a github-actions source's repos names jobsFrom, the repo the runner group may list, once",
  sourceAppIdsDiffer: "taskbox.json: actionsAppId and the source's appId differ",
  sourceApp: "taskbox.json: a source's app is the App's slug",
  sourceNoSetting: (key: string) => `taskbox.json: a source has no setting ${key}`,

  // taskbox.json: classes
  classesList: "taskbox.json: classes is a list of at most 8 rules",
  className: "taskbox.json: each class has its own short name, never jobs",
  classNoSetting: (name: string, key: string) => `taskbox.json: class ${name} has no setting ${key}`,
  classNeedsWhen: (name: string) => `taskbox.json: class ${name} needs when.event, when.label or both`,
  classWhenNoSetting: (name: string, key: string) => `taskbox.json: class ${name}'s when has no setting ${key}`,
  classWhenEvent: (name: string) => `taskbox.json: class ${name}'s when.event is a list of event names, such as merge_group`,
  classWhenLabel: (name: string) => `taskbox.json: class ${name}'s when.label is one of equals, startsWith or endsWith, with a label's characters`,

  // taskbox.json: timings
  timingsObject: "taskbox.json: timings is an object",
  timingsNoSetting: (key: string) => `taskbox.json: timings has no setting ${key} that this release reads, so it is passed over`,
  timingsRange: (key: string, low: number, high: number) => `taskbox.json: timings.${key} is ${low} to ${high}`,

  // taskbox.json: update
  updateObject: "taskbox.json: update is the update settings",
  updateNotASetting: (key: string) => `taskbox.json: update.${key} isn't an update setting`,
  updateAuto: "taskbox.json: update.auto is true or false",
  updateWindow: "taskbox.json: update.window is a time range in the box's own time, such as 02:00-05:00",
  updateChannel: "taskbox.json: update.channel is stable or beta",
  updateWhole: (key: string, lo: number, hi: number) => `taskbox.json: update.${key} is a whole number, ${lo} to ${hi}`,

  // taskbox.json: workspaces
  workspacesObject: "taskbox.json: workspaces is an object",
  workspacesNotASetting: (key: string) => `taskbox.json: workspaces.${key} isn't a workspaces setting`,
  workspacesWhole: (key: string, low: number, high: number) => `taskbox.json: workspaces.${key} is a whole number, ${low} to ${high}`,
  workspacesSizesObject: "taskbox.json: workspaces.sizes is an object of light, heavy and whole",
  workspacesSizesAt: (name: string) => `taskbox.json: workspaces.sizes.${name}`,
  sizeNotASize: (at: string) => `${at} isn't a size: the sizes are light, heavy and whole`,
  sizeIsObject: (at: string) => `${at} is an object`,
  sizeNotASetting: (at: string, key: string, name: string, keys: string) => `${at}.${key} isn't a setting of a ${name} size: it takes ${keys}`,
  sizeCpus: (at: string) => `${at}.cpus is 1 to 64`,
  sizeMemory: (at: string) => `${at}.memoryGB is whole GB, 1 to 512`,
  sizeNice: (at: string) => `${at}.nice is 0 to 20`,
  sizeMaxAtOnceWhole: "1: a Whole never runs beside another workspace",
  sizeMaxAtOnceRange: "1 to 8",
  workspaceSizeMaxAtOnce: (at: string, limit: string) => `${at}.maxAtOnce is ${limit}`,
  sizeHeavyHoldsLight: "taskbox.json: workspaces.sizes.heavy holds at least what light holds",

  // Help: what an option or argument is called
  valueCommit: "COMMIT",
  valueId: "ID",

  // Job kinds, in words
  kindMacos: "macOS",
  kindLinux: "Linux",

  // A guarded setting: what confirm shows
  guardedNothing: "nothing",
  guardedChange: (path: string, from: string, to: string, why: string) => `${path}: ${from} to ${to} (${why})`,

  // Log lines
  confirmNotRaised: (sha: string, why: string) => `settings: the confirm for ${sha} couldn't be raised: ${why}`,
  settingsLine: (why: string) => `settings: ${why}`,
  commitNotValidLog: (sha: string, why: string) => `settings: commit ${sha} isn't valid: ${why}`,
  repoUnreadableLog: (why: string) => `settings: the settings repo can't be read: ${why}`,
  confirmCameLate: (sha: string) => `settings: a confirm for ${sha} came after it stopped waiting`,
  confirmNoLongerMatches: (sha: string) => `settings: commit ${sha} no longer matches what confirm showed, so nothing applied`,
  confirmAsksAgain: (sha: string) => `settings: commit ${sha} no longer matches what confirm showed; it asks again`,
  confirmAppliedLog: (sha: string) => `settings: commit ${sha} confirmed and applied`,
  confirmWindowLog: (sha: string) => `settings: commit ${sha} confirmed; it applies in the update window, after a drain`,
} as const;
