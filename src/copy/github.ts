// GitHub: connecting the Apps, the App keys and the key keeper.
// Every line taskbox prints here lives in this folder. Edit the words; keep the ${...} parts.

export const github = {
  // Connect: making an App
  makeNeedsOrgOwner: (org: string, roleName: string, name: string) => `You need to be an owner of ${org}. Your browser opens GitHub to make ${roleName}, ${name}: click Create GitHub App.`,
  conversionAnswered: (status: number) => `it answered ${status}`,
  conversionUnreachable: "it couldn't be reached",
  conversionFailed: (what: string, name: string, appsUrl: string) => `GitHub didn't give the box the App (${what}). If ${name} is listed at ${appsUrl}, delete it there: whoever converted its code first holds its key, and it was never installed. Then type taskbox connect github again.`,
  conversionFailedEvent: (name: string) => `The box's conversion of ${name}'s code failed.`,
  madeSomethingWontUse: (why: string, deleteLine: string) => `GitHub made something the box won't use: ${why}. Nothing was kept.${deleteLine}`,
  appRefusedEvent: (why: string) => `An App was refused: ${why}.`,
  githubUnreachableForWebhook: "GitHub couldn't be reached for the App's webhook",
  privateNotAsked: "GitHub couldn't be asked whether the App is private",
  deleteThenAgain: (why: string) => `${why}. Delete it, then type taskbox connect github again`,
  madeButKeyNotHanded: (slug: string, why: string, deleteLine: string) => `The App ${slug} is made, but its key couldn't be handed to the GitHub key keeper: ${why}. ${deleteLine}`,
  madeEvent: (roleName: string, slug: string) => `Made ${roleName} ${slug}.`,
  madeApp: (slug: string) => `Made the App ${slug}.`,
  madeBeforeFinishing: (slug: string) => `The App ${slug} was made before and isn't kept yet: taskbox finishes it.`,
  boxJsonSetAside: (problem: string) => `box.json was set aside (${problem}), so it is written anew with only what connect keeps.`,

  // Connect: proving an App
  githubUnreachable: "GitHub couldn't be reached",
  appKeyRefused: "GitHub refuses the App's key (401): the App was deleted, or its key revoked",
  clockOffRefusesEveryKey: (off: number) => `the box's clock is ${off} s off GitHub's, so GitHub refuses every key. Set the clock right (System Settings, General, Date & Time), then type taskbox connect github again`,
  githubAnsweredForApp: (status: number) => `GitHub answered ${status} for the App`,
  keySignsAsAnotherApp: "the key signs as another App",
  appHasOtherRightsThanOwn: (rights: string) => `the App has other rights than its own. On its Permissions page, leave only ${rights}`,
  appLacksRights: (rights: string) => `the App lacks ${rights}. On its Permissions page, add it, then approve it on its Configure page`,
  appSubscribesToWebhookEvents: "the App subscribes to webhook events. Turn its webhook off",
  appHasWebhook: "the App has a webhook",
  githubAnsweredForInstallations: (status: number | string) => `GitHub answered ${status} for the App's installations`,
  installationsListEmpty: "GitHub's list of the App's installations had none",
  githubAnsweredForToken: (status: number | string) => `GitHub answered ${status} for a token`,
  githubAnsweredForRepos: (status: number | string) => `GitHub answered ${status} for the App's repositories`,
  notYet: (why: string) => `Not yet: ${why}.`,
  connectOpEnded: "the connect op ended",

  // Connect: finishing, checking and fixing an App
  madeBeforeKeyGone: (slug: string, deleteLine: string) => `The App ${slug} was made before, but its key is gone, so it is dropped. ${deleteLine}`,
  roleIsV2s: (roleName: string, appId: number) => `${roleName} (App ${appId}) is v2's, and the upgrade to v3 adopts it with its key: as your admin user, type taskbox update. connect github makes no App beside it.`,
  rolePasses: (roleName: string, slug: string, repos: string) => `${roleName} ${slug} passes: on ${repos}, with its own rights and no more.`,
  notConnected: (why: string) => `Not connected: ${why}.`,
  roleCouldntBeChecked: (roleName: string, why: string) => `${roleName} couldn't be checked: ${why}. Nothing changed; type taskbox connect github again.`,
  roleNeedsFixOpening: (roleName: string, slug: string, why: string) => `${roleName} ${slug}: ${why}. Your browser opens the page that fixes it. Waiting up to 10 minutes.`,
  notConnectedOnceFixed: (why: string) => `Not connected: ${why}. Type taskbox connect github again once it is fixed.`,
  roleReplacedBecause: (roleName: string, name: string, why: string) => `${roleName} ${name}: ${why}. taskbox makes a new App in its place.`,
  roleHasNoKeeperKey: (roleName: string, appId: number) => `${roleName} (App ${appId}) has no key with the GitHub key keeper. taskbox makes a new App in its place.`,
  chooseReposAndInstall: (repos: string) => `On the next page, choose Only select repositories, pick ${repos}, and click Install. Waiting up to 10 minutes.`,
  notConnectedAppKept: (why: string, slug: string) => `Not connected: ${why}. The App ${slug} is kept for the next try: type taskbox connect github to finish it, or taskbox op cancel to drop it.`,
  installedEvent: (roleName: string, slug: string) => `${roleName} ${slug} is installed and proved.`,

  // Connect: keeping and the result
  notConnectedBoxJsonSame: (why: string) => `Not connected: ${why}. Nothing in box.json changed; type taskbox connect github again.`,
  replacedAppUnreachable: (appId: number, org: string) => `The App it replaces (App ${appId}) can't be reached with its key: uninstall and delete it on GitHub, ${org}'s Settings, GitHub Apps.`,
  keptEvent: (roleName: string, slug: string) => `${roleName} ${slug} is kept.`,
  connectEndedBeforeKeeping: "The connect ended before it kept anything (its deadline, or op cancel).",
  jobsRepoInOtherOrg: (jobs: string, jobsOwner: string, org: string) => `The jobs repo, ${jobs}, is in ${jobsOwner}, and this box's org is ${org}. The job source App installs only in its own org. Nothing changed.`,
  bothAppsPass: "Both Apps pass. Nothing changed.",
  connected: (apps: string) => `Connected: ${apps}. The loop takes them once no job runs. taskbox check shows them.`,
  jobsRepoNeedsSettings: (jobs: string) => `The jobs repo ${jobs} also needs jobsFrom and its workflows in the settings (a settings PR).`,
  connectRunningAlready: (op: string) => `A connect (${op}) is running already. taskbox op show ${op} -w follows it.`,

  // Disconnect
  noJobSourceApp: "This box has no job source App. Nothing changed.",
  notDisconnected: "Not disconnected. Nothing changed.",
  disconnectedEvent: (named: string) => `The job source App ${named} is disconnected.`,
  disconnectedUninstalled: (named: string) => ` The App ${named} is uninstalled.`,
  disconnectedUninstallYourself: (named: string, org: string) => ` Uninstall the App ${named} on GitHub: ${org}'s Settings, GitHub Apps, ${named}, Configure.`,
  githubKeepsAppUntilDeleted: (org: string) => `GitHub keeps the App until you delete it: ${org}'s Settings, GitHub Apps.`,
  disconnected: (uninstalled: string, deleteLine: string) => `Disconnected. The box follows the jobs its VMs take.${uninstalled} ${deleteLine}`,

  // Connect: cancelled
  droppedApp: (slug: string, deleteLine: string) => `Dropped the App ${slug} from this box. ${deleteLine}`,
  droppedAppKey: (slug: string, deleteLine: string) => `Dropped the App ${slug}'s key from this box, but it couldn't be uninstalled: uninstall it on GitHub. ${deleteLine}`,

  // Connect: the controller's codes
  codeCarriesAlone: "a connect code carries its op, its state and its code alone",
  codeNamesOp: "a connect code names its op",
  codeCarriesState: "a connect code carries its op's state",
  codeIsOneCode: "a connect code is one code",
  connectCarriesOneHashPerApp: "a controller's connect carries one state hash per App",
  noConnectByThatOp: "no connect by that op is open on this box",
  connectTakesCodeAtBox: "that connect takes its code at the box",
  connectNotMakingApp: "the open connect isn't making an App now",
  codeNotThisConnectsState: "that code doesn't carry this connect's state",
  connectTookCodeAlready: "this connect took a code for that App already",
  noAppMadeInTime: "No App was made in time. Nothing changed. Type taskbox connect github to start again.",
  boxTookCode: "The box took the code.",
  guardDidntRecordKeeping: "the guard didn't record the keeping phase",

  // Connect: adopting v2's Apps
  adoptKeyNotServiceAccounts: (roleName: string, path: string) => `${roleName}'s key at ${path} isn't a key file of the service account's own, so it wasn't adopted.`,
  adoptRefused: (roleName: string, appId: number, why: string) => `${roleName} (App ${appId}) wasn't adopted: ${why}.`,
  adopted: (roleName: string, slug: string) => `Adopted ${roleName} ${slug}.`,
  atticNotRoots: (attic: string) => `${attic} isn't root's alone, so the old key files stay where they are.`,
  oldKeyFileMoved: (file: string) => `Moved the old key file ${file} out of the service account's reach.`,

  // Connect: the page that opens GitHub
  pageTitle: "taskbox connect github",
  pageOpening: (roleName: string) => `taskbox is opening GitHub to make ${roleName}. If nothing happens, click the button.`,
  pageButton: "Open GitHub",
  runnerAppName: "the runner App",
  jobSourceAppName: "the job source App",
  runnerRights: "Self-hosted runners write, Contents read and Metadata read",
  sourceRights: "Actions read and Metadata read",

  // Connect: what GitHub sent back for a new App
  answerNoPrivateKey: "GitHub's answer has no private key",
  answerNoApp: "GitHub's answer has no App",
  answerNamesOtherApp: "GitHub's answer names the box's other App",
  appNotMadeByThisConnect: "the App wasn't made by this connect",
  noOne: "no one",
  appBelongsToOther: (who: string, org: string) => `the App belongs to ${who}, and this box's org is ${org}`,
  appHasOtherRightsThan: (rights: string) => `the App has other rights than ${rights}`,
  appSubscribesToEvents: "the App subscribes to events",
  appIsPublic: "the App is public",
  appIsPublicReadable: "the App is public: anyone can read it without signing in",
  didntSayAppPrivate: (what: string) => `GitHub didn't say the App is private (${what})`,
  itAnswered: (status: number) => `it answered ${status}`,
  itCouldntBeReached: "it couldn't be reached",
  githubAnsweredForWebhook: (status: number) => `GitHub answered ${status} for the App's webhook`,

  // Connect: installing an App
  appNotInstalledYet: "the App isn't installed yet",
  appInstalledManyTimes: (times: number, org: string) => `the App is installed ${times} times; it may be installed once, on ${org}`,
  appInstalledOnOtherAccount: (account: string, org: string) => `the App is installed on ${account}, and this box's org is ${org}`,
  anAccount: "an account",
  appInstalledOnAllRepos: "the App is installed on All repositories. On its Configure page, choose Only select repositories",
  installationSuspended: "the App's installation is suspended",
  installationHasOtherRights: (rights: string) => `the App's installation has other rights than ${rights}`,
  installationLacksRights: (rights: string) => `the App's installation lacks some of ${rights}: approve its new permissions on its Configure page`,
  reposListNoNames: "GitHub's list of the App's repositories had no names",
  appReachesExtraRepos: (extra: string, want: string) => `the App also reaches ${extra}. On its Configure page, leave only ${want}`,
  appNotOnReposYet: (missing: string) => `the App isn't on ${missing} yet. On its Configure page, under Only select repositories, add it`,
  keepsAppUntilDeleted: (slug: string, advancedPage: string) => `GitHub keeps the App ${slug} until you delete it: ${advancedPage}, Delete GitHub App.`,

  // GitHub failing: errors from a call
  githubAnswered: (what: string, status: number) => `GitHub ${what} answered ${status}`,
  didntFinish: (what: string) => `GitHub ${what} didn't finish within 30 s`,
  notJson: (what: string) => `GitHub ${what} answered with something other than JSON`,
  didntAnswer: (what: string) => `GitHub ${what} didn't answer within 30 s`,
  couldntBeReached: (what: string) => `GitHub ${what} couldn't be reached`,
  askedToWaitUntilIso: (at: string) => `GitHub asked the box to wait until ${at}`,

  // GitHub failing: the status row and what to do
  askedToWaitUntil: (at: string) => `GitHub asked the box to wait until ${at}, so it starts no VM until then`,
  waitsCarriesOnAfterThat: "Waits by itself: it carries on after that.",
  failingTimesInARow: (detail: string, failures: number, since: string) => `${detail}, ${failures} times in a row since ${since}`,
  aWhileAgo: "a while ago",
  refusesKey: "GitHub refuses the App's key (401)",
  refusesKeyNext: "At the box: make a new key for the App on GitHub, then type taskbox update.",
  clockOffMinutes: (minutes: number, direction: string) => `the box's clock is ${minutes} min ${direction}, so GitHub refuses its key`,
  fast: "fast",
  slow: "slow",
  clockOffNext: 'At the box: turn on "Set time and date automatically" in System Settings, General, Date & Time.',
  installationGone: "GitHub says the App's installation or the runner group is gone (404)",
  installationGoneNext: "From away: on GitHub, check the App is installed and the runner group exists.",
  refusesRunner: (status: string) => `GitHub refuses the box's runner${status}`,
  refusesRunnerNext: "From away: on GitHub, check the App's permissions and the runner group's repos.",
  rateLimited: "GitHub asked the box to wait (rate limit)",
  rateLimitedNext: "Waits by itself: it carries on after the wait.",
  didntAnswerBox: (kind: string, status: string) => `GitHub didn't answer the box (${kind}${status})`,
  triesAgainEveryMinute: "Waits by itself: it tries again every minute.",

  // GitHub calls: the App's key and the runner group
  keyNotReadable: "the App's key couldn't be read as a private key",
  mainNotACommit: "taskbox main doesn't name a commit",
  noRunnerGroupNamed: (group: string) => `no runner group named ${group}`,
  groupMustBeSelectedPrivate: (group: string) => `runner group ${group} must be limited to selected private repositories`,
  groupMustListOnly: (group: string, repo: string) => `runner group ${group} must list ${repo} only`,
  runnerDeleteAnswered: (status: number) => `GitHub runner delete answered ${status}`,
  commitNotMergedPr: "That commit of taskbox is not a pull request merged on GitHub, so nothing was installed.",

  // Connect from the controller: starting it
  beginTakesNo: (extra: string) => `connect begin takes no ${extra}`,
  jobsIsRepo: "--jobs is the jobs repo, as ORG/REPO",
  connectCouldntStart: (why: string) => `The connect couldn't start: ${why}.`,
  jobDidntStart: "its job didn't start",
  connectCouldntStartJob: "The connect couldn't start its job on the box. taskbox logs at the box says why.",
  connectStarted: (op: string) => `The connect ${op} started: the controller's browser makes what is missing.`,

  // Connect from the controller: the job's end
  childOpNotConnect: "the child's op isn't a connect from the controller",
  appNotMadeTrueOpLog: "an App couldn't be made true; the op's log says why",
  keeperAccountMissing: (account: string) => `the GitHub key keeper's account, ${account}, isn't on this Mac`,

  // Connect: cancel
  opWayBack: "It is keeping its Apps already: taskbox connect status shows them once it ends.",

  // The guard puts the key keeper's daemon back
  keeperBackDid: "keeping: put the GitHub key keeper's daemon back, so GitHub calls go through it again",
  keeperBackNoAccount: (account: string) => `the GitHub key keeper's daemon is gone and its account, ${account}, isn't on this Mac. As your admin user at the box, type taskbox update`,
  keeperBackNoPlist: (bug: string) => `the GitHub key keeper's daemon is gone and this release has no plist to put back. ${bug}`,
  keeperWhat: "the GitHub key keeper",
  keeperDownTimes: (times: number, since: string) => `the GitHub key keeper isn't running, so the box can't ask GitHub, ${times} times in a row since ${since}`,
  keeperDaemonGone: "the GitHub key keeper's daemon is gone, so the box's GitHub calls fail as network",
  keeperStopped: "the GitHub key keeper isn't running, so the box's GitHub calls fail as network",
  keeperDownFix: "The guard puts the key keeper back within a minute. If it stays, at the box, as your admin user, type taskbox update.",
  guardwatchWhat: "guardwatch",
  keeperSocketMissing: "the GitHub key keeper's socket isn't there",
  keeperBackNotLoaded: (why: string) => `the GitHub key keeper's daemon didn't load again (${why}). As your admin user at the box, type taskbox update`,

  // The key keeper's counts
  keeperAnsweredInHour: (total: number, hour: string) => `The GitHub key keeper answered ${total} asks in the hour from ${hour}:00.`,

  // Also shown for: check rows (the key keeper and the Apps)
  rowRunnerApp: "Runner App",
  rowOtherRunners: "Other runners in the org",
  rowOldAppKeys: "Old App keys",
  rowKeyUseLog: "Key use log",
  rotateRunnerFix: "taskbox key rotate runner",
  rotateSourceFix: "taskbox key rotate source",
  keeperNotOnBox: "the GitHub key keeper isn't on this box",
  keyFailFromAway: (why: string, fix: string) => `${why}. From away: ${fix}`,
  clockFail: (why: string) => `${why}. Set the box's clock right: System Settings, General, Date & Time`,
  keeperUnreachableAsUser: "the GitHub key keeper can't be reached by this user: run taskbox check as your admin user",
  appReachesRunnerGroup: (app: string) => `${app} reaches its runner group`,
  boxHasNoSourceApp: "this box has no job source App: it follows the jobs its VMs take",
  sourceAppReadsQueue: "the job source App reads the jobs repo's queue, and nothing more",
  groupAllowsPublic: (group: string | undefined) => `runner group ${group} allows public repositories, and no box runs a public repo's jobs. On GitHub, turn Allow public repositories off`,
  groupAnyWorkflow: (group: string | undefined) => `runner group ${group}: any workflow of its repo, as set on GitHub`,
  groupWorkflows: (group: string | undefined, workflows: number) => `runner group ${group}: ${workflows} allowed workflows, only this box's runners`,
  onlyOurRunnersInOrg: "only taskbox's runners are in the org",
  orgHasOtherRunners: (them: string) => `the org has other self-hosted runner groups or runners: a stolen runner key can take their jobs (${them})`,
  groupNamed: (name: string) => `group ${name}`,
  runnerNamed: (name: string) => `runner ${name}`,
  appsStillV2: "the box's Apps are still v2's",
  serviceAccountHoldsNoKey: "the service account holds no App key",
  oldKeyFilesReadable: (count: number, plural: string, first: string | undefined) => `the service account can still read ${count} old App key file${plural} (${first}): a job that escaped could use it. As your admin user, type taskbox update`,
  keeperCounts: (hours: number) => `the GitHub key keeper counts what it hands out (${hours} hours kept)`,
  keeperCountsStale: (bugIfStays: string) => `the GitHub key keeper's counts haven't been written for two hours. ${bugIfStays}`,

  // Help and usage: the key keeper
  helpBroker: "The GitHub key keeper: holds both Apps' keys and answers a closed set of asks.",
  keeperRunsByItself: (account: string) => `The GitHub key keeper runs by itself, as ${account}. Type taskbox connect status to see the Apps.`,
  keeperCantStart: (why: string) => `The GitHub key keeper can't start: ${why}. Type taskbox update as your admin user.`,

  // Connect github: at the box
  runsAtBoxOnly: (which: string) => `taskbox ${which} github runs at the box only, in Terminal, as your admin user: it opens a browser there. Over Screen Sharing is fine.`,
  runAsAdmin: (which: string) => `Run taskbox ${which} github as your admin user.`,
  keeperAccountNotOnMac: (account: string) => `The GitHub key keeper's account, ${account}, isn't on this Mac. As your admin user, type taskbox update first.`,
  connectRunningDisconnect: (op: string) => `A connect (${op}) is running. Wait for it, or taskbox op cancel ${op}, then disconnect.`,
  confirmDisconnect: (app: string) => `Disconnect the job source App ${app}? Its key on this box is deleted. Type yes to go on: `,
  bootIdentityUnreadable: "This boot's identity can't be read, so the connect can't be recorded. Nothing changed.",
  browserDidntOpen: "If the browser doesn't open, type taskbox connect github again.",
  stoppedWithCtrlC: "stopped at the box with Ctrl-C",
  stoppedAppKept: "Stopped. An App made already is kept for the next taskbox connect github, which finishes it.",
  connectEndedStop: "The connect ended (its deadline, or op cancel).",
  noAppWithinHour: "No App was made within the hour. Nothing changed. Type taskbox connect github to start again.",
  pageStoppedBeforeApp: "taskbox's page for GitHub stopped before GitHub sent the App back. Type taskbox connect github to try again.",
  appNotMadeTrueCommand: "an App couldn't be made true; the command said why",
  signOutOfGithub: "Sign out of GitHub in that browser window now: your picture, top right, Sign out.",

  // Connect github: from the controller
  beginIsSigned: "taskbox connect begin is signed from a paired controller: there, taskbox connect github --box NAME.",
  codeTakesStateAndCode: "connect code takes --state and --code.",
  guardHasntAnsweredCode: (request: string) => `The box's guard hasn't answered the code (${request}). taskbox check says why.`,

  // Help: connect, disconnect
  helpConnectGithub: "Makes the box's two GitHub Apps true: makes, asks for rights or repos, installs, proves, keeps.",
  didConnectGithub: "Ran connect github.",
  helpConnectListen: "connect github's listener on 127.0.0.1, as the person at the browser.",
  helpConnectBegin: "Starts a connect github the controller's browser runs.",
  helpConnectCode: "Gives the box the code GitHub sent the controller for a connect's App.",
  helpDisconnectGithub: "Uninstalls the job source App, keeps none as the source, and deletes its key, after a typed yes.",
  didDisconnectGithub: "Ran disconnect github.",

  // Help: key
  helpKeyList: "Each key: fingerprint, App, age, and a rotation in progress.",
  helpKeyRotate: "Rotates runner, source, approver or tailscale: the old key works until the new one is proved.",
  helpKeyAdd: "Approves the approver key a new controller offered this box. Each box then shows it at taskbox confirm.",
  helpKeyOffer: "Offers this controller's approver key to the box, for key trust approver at the box.",
  helpKeyCode: "Gives the box the code GitHub sent the controller for a rotation's new App.",
  helpKeyTrustApprover: "Pins the first approver key a controller offered, after showing its fingerprint here. At the box only.",
  helpKeyTrustRelease: "Pins the release keys in a file you checked, when every pinned release key is lost. At the box only.",
  helpKeyResetApprover: "Clears every approver key this box trusts, for a lost controller. At the box only.",

  // The key keeper: what it refuses
  keeperDoesntAnswerThatAsk: "the GitHub key keeper doesn't answer that ask",
  notAnAsk: "not an ask",
  askIsGuards: "that ask is the guard's alone",
  keeperAnswersAtMost: (ask: string, perHour: number) => `the GitHub key keeper answers ${ask} at most ${perHour} times an hour`,
  noRunnerApp: "this box has no runner App",
  noSourceApp: "this box has no job source App",
  runnerWord: "runner",
  jobSourceWord: "job source",
  keyNotWithKeeper: (role: string) => `the ${role} App's key isn't with the GitHub key keeper`,
  runnerKeyNotWithKeeper: "the runner App's key isn't with the GitHub key keeper",
  repoNotRead: "that repo isn't one this box reads",
  runnerNamePrefix: "a runner's name starts with this box's runner name prefix",
  runnerLabelsCount: "a runner takes one to ten labels",
  runnerOnlyBoxLabels: "a runner takes only this box's labels",
  runnerGoesInBoxGroup: "a runner goes in this box's group",
  onlyBoxGroupRead: "only this box's group is read",
  runnerNamedById: "a runner is named by its ID",
  runnerNotMadeHere: "that runner isn't one this box made",
  workflowsPatterns: "workflows are org/repo/.github/workflows/file.yml@ref patterns, at most 100",
  orgIsName: "an org is a GitHub organisation's name",
  settingsRepoIsOwnerName: "the settings repo is owner/name",
  boxNameIsLabel: "a box's name is a MagicDNS label",
  settingsFileTooBig: (path: string, kb: number) => `the settings repo's ${path} isn't a file of at most ${kb} KB`,
  runnerNotInstalledOn: (repo: string) => `the runner App isn't installed on ${repo}`,

  // The key keeper: what GitHub said to it
  keeperGithubAnswered: (status: number | string, what: string) => `GitHub answered ${status} for ${what}`,
  keeperClockOff: (off: number) => `the box's clock is ${off} s off GitHub's, so GitHub refuses every key`,
  githubUnreachableNamed: (name: string) => `GitHub couldn't be reached (${name})`,
  runnerInstallationNoId: "GitHub's answer for the runner App's installation had no ID",
  sourceInstallationNoId: "GitHub's answer for the job source App's installation had no ID",
  runnerConfigNone: "GitHub's answer for a runner's config had none",
  settingsNoDefaultBranch: "GitHub's answer for the settings repo had no default branch",
  settingsHeadNoCommit: "GitHub's answer for the settings repo's head had no commit",
  whatRunnerInstallation: "the runner App's installation",
  whatRunnerToken: "the runner App's token",
  whatRunnerGroups: "the runner groups",
  whatGroupRepos: "the runner group's repositories",
  whatGroupRunners: "the runner group's runners",
  whatSourceInstallation: "the job source App's installation",
  whatSourceToken: "the job source App's token",
  whatRunnerConfig: "a runner's config",
  whatRunnerRemoval: "a runner's removal",
  whatOrgRunners: "the org's runners",
  whatGroupWorkflows: "the runner group's workflows",
  whatSettingsFile: (path: string) => `the settings repo's ${path}`,
  whatRunnerRepos: "the runner App's repos",
  whatSettingsInstallation: "the runner App's installation on the settings repo",
  whatSettingsToken: "the runner App's token on the settings repo",
  whatSettingsRepo: "the settings repo",
  whatSettingsHead: "the settings repo's head commit",
  answerHeldBack: "the answer was held back",

  // The key keeper: asking it
  keeperDidntAnswerInTime: "the GitHub key keeper didn't answer in time",
  keeperAnswerTooLong: "the GitHub key keeper's answer is too long",
  keeperAnswerNotOne: "the GitHub key keeper's answer isn't one",
  keeperNotRunning: "the GitHub key keeper isn't running",
  keeperAnswerNoGroup: "the GitHub key keeper's answer had no group",
  keeperAnswerNoRunnerConfig: "the GitHub key keeper's answer had no runner config",
  keeperAnswerNoToken: "the GitHub key keeper's answer had no token",

  // Key rotation: the job the guard starts
  rotateChildNotFromController: "the child's op isn't a rotation from the controller",
  rotateChildNoSealKey: "the rotation names no key to seal its link to",
  rotateChildNoKeeperAccount: (account: string) => `the GitHub key keeper's account, ${account}, isn't on this Mac`,
  rotateChildNotARotation: "the child's op isn't a rotation it runs",
  rotateChildOpenUrl: (url: string) => `open ${url}`,
  rotateChildStopped: "the rotation stopped; the op's log says why",

  // key rotate: what the command accepts
  rotateTakesOneOf: "key rotate takes one of runner, source, approver and tailscale",
  rotateTakesNoFlag: (which: string, flag: string) => `key rotate ${which} takes no --${flag}`,
  rotateTimeoutIsDuration: "--timeout is a duration",
  rotateNeedsStateHash: (which: string) => `key rotate ${which} from the controller carries its state's hash (--state)`,
  rotateNeedsSealKey: "key rotate tailscale from the controller carries the key that seals its link (--seal)",
  rotateApproverNeedsNew: "key rotate approver takes --new, the new key's base64",

  // key rotate: starting
  rotateOtherOpRunning: (type: string, id: string) => `A ${type} (${id}) is running. taskbox op show ${id} -w follows it.`,
  rotateAppAlreadyRunning: (role: string, id: string) => `The ${role} rotation ${id} is running already.`,
  rotateAppStarted: (role: string) => `The ${role} rotation started: the controller's browser makes the new App. The old App stays in use until the new one is proved.`,
  rotateJobDidntStart: "its job didn't start",
  rotateCouldntStart: (why: string) => `The rotation couldn't start: ${why}.`,
  rotateCouldntStartJob: "The rotation couldn't start its job on the box. taskbox logs at the box says why.",
  rotateTsRunning: (id: string) => `A Tailscale rotation (${id}) is running, and its link went to the controller that asked. taskbox op cancel ${id} ends it.`,
  rotateTsStarted: "The Tailscale rotation started: the box drains, then signs in again. Its sign-in link comes back to this controller alone.",
  rotateAtBoxRunning: (which: string, id: string) => `A ${which} rotation (${id}) is running already. taskbox op show ${id} -w follows it.`,

  // key rotate: waiting on the guard
  rotateEnded: "the rotation ended",
  rotateGuardDidntRecord: (phase: string) => `the guard didn't record the ${phase} phase`,

  // key add
  keyAddTakes: "key add takes approver and --new",

  // Cancelling a key rotation
  rotateOldAppStaysInUse: "The old App stays in use.",
  rotateAppWayBack: "It is switching to the new App already: taskbox key list shows it once it ends.",
  rotateTsWayBack: "The box is signing in with its new key: the Tailscale row in taskbox check says when it is back.",
  rotateApproverWayBack: "The new key is pinned already: taskbox key list shows it.",
  rotateApproverConfirmedCantCancel: "The rotation was confirmed at the box already, so it can't be cancelled. The new key is pinned.",
  rotateApproverWaitDropped: "The wait for confirm is dropped; the box keeps the old key.",
  rotateApproverNothingWaited: "Nothing waited for confirm.",

  // Also shown for: approver keys (taskbox check)
  approverRowName: "Approver keys",
  approverRowUnreadable: (why: string) => `approvers.json can't be read (${why}), so no signed request applies. At the box: as your admin user, taskbox key reset approver, then taskbox key trust approver`,
  approverRowNonePinned: "no approver key is pinned, so signed commands and workspaces wait. At the box: as your admin user, taskbox key trust approver",
  approverRowPinned: (count: number, fingerprints: string) => `${count} pinned: ${fingerprints}`,

  // Retired Apps row (taskbox check)
  retiredRowName: "Retired Apps",
  retiredRowStillInstalled: (apps: string, single: boolean, links: string, role: string) => `a rotation switched from ${apps}, and ${single ? "it is" : "they are"} still installed, so a copy of the old key still works. Uninstall on GitHub: ${links}, or type taskbox key rotate ${role} again, which tries with the key it kept.`,
  retiredRowNoneLeft: "no App a rotation retired is left on GitHub",
  retiredRowLeft: (apps: string, single: boolean, links: string) => `a rotation retired ${apps}, and GitHub keeps ${single ? "it" : "them"} until you delete ${single ? "it" : "them"}: ${links}`,

  // Keys row (taskbox check)
  keysRowName: "Keys",
  keysRowUnreadable: "no key's age can be read by this user: run taskbox check as your admin user",
  keysRowAge: (key: string, days: number) => `${key} ${days} day${days === 1 ? "" : "s"}`,
  keysRowRotatesPast: (line: string, max: number) => `${line}; each rotates past ${max} days`,
  keysRowPastMax: (keys: string, single: boolean, max: number, line: string, first: string) => `${keys} ${single ? "is" : "are"} past keys.maxAgeDays, ${max}: ${line}. From the controller: taskbox key rotate ${first}`,

  // key trust, key reset and key rotate at the box: who may run them
  keyGateOverSsh: (what: string) => `taskbox ${what} runs at the box only, as your admin user: the box's own screen is what you check.`,
  keyGateNotAdmin: (what: string) => `Run taskbox ${what} at the box as your admin user.`,
  keyTrustDid: "Pinned the approver key.",
  keyTrustReleaseDid: "Pinned the release keys.",
  keyResetDid: "Cleared the approver keys.",
  keyNothingChanged: "Nothing changed.",

  // key rotate at the box
  keyRotateUsage: "key rotate takes one of runner, source, approver and tailscale.",
  keyRotateApproverAtController: "key rotate approver runs on the controller that holds the approver key: there, taskbox key rotate approver. Each box then shows the new key at taskbox confirm.",
  keyRotateControllerFlags: "--state, --seal and --new are the controller's, for a signed key rotate.",
  keyRotateNoDetach: "At the box the rotation runs in this terminal, so --detach isn't taken here. From the controller it detaches.",
  keyRotateNoBootId: "This boot's identity can't be read, so the rotation can't be recorded. Nothing changed.",
  keyRotateNoKeeperAccount: (account: string) => `The GitHub key keeper's account, ${account}, isn't on this Mac. As your admin user, type taskbox update first.`,
  keyRotating: (which: string, id: string, before: string) => `Rotating the ${which} key (${id}). The old key works until the new one is proved. taskbox op cancel ${id} ${before} stops it.`,
  keyRotatingBeforeReconnecting: "before reconnecting",
  keyRotatingBeforeSwitching: "before switching",
  keyRotateTsLinkIntro: "Open this link in a browser signed in to your Tailscale account, and approve the box. Whoever opens it first takes the box, so open it now and share it with nobody:",
  keyRotateBrowserDidntOpen: "If the browser doesn't open, type taskbox key rotate again.",
  keyRotateSignOut: "Sign out of GitHub in that browser window now: your picture, top right, Sign out.",

  // key rotate at the box: stopped
  keyRotateCtrlCWhy: "stopped at the box with Ctrl-C",
  keyRotateCtrlC: "Stopped. The old key is still in use; a new App made already is finished by the next taskbox key rotate.",
  keyRotateAtBoxEnded: "The rotation ended (its deadline, or op cancel).",
  keyRotateNoAppInTime: "No App was made in time. The old App is still in use.",
  keyRotatePageStopped: "taskbox's page for GitHub stopped before GitHub sent the App back. The old App is still in use.",
  keyRotateStoppedCommand: "the rotation stopped; the command said why",

  // key rotate at the box: done
  keyRotateDid: (which: string) => `Rotated the ${which} key.`,
  keyRotateDidNot: "The old key is still in use.",

  // key add, key code and key offer
  keyAddAtController: "key add approver is signed from a paired controller: there, taskbox key add approver --box NAME. The box then shows the new key at taskbox confirm.",
  keyCodeUsage: "key code takes --state and --code.",
  keyOfferUsage: "key offer approver takes --key, the key's base64.",
  keySpoolNoAnswer: (kind: string, id: string) => `The box's guard hasn't answered the ${kind} request (${id}). taskbox check says why.`,

  // key list
  keyRowNone: "none yet: taskbox connect github",
  keyRowApproversUnreadable: (why: string) => `approvers.json can't be read (${why})`,
  keyRowNoneApprover: "none pinned: at the box, taskbox key trust approver",
  keyRowOffered: "offered by a controller and waiting: a paired controller approves it with taskbox key add approver",
  keyRowTailnetPinned: "pinned to its tailnet",
  keyRowTailnetNotPinned: "its tailnet isn't pinned: at the box, taskbox update pins it",
  keyListAppFallback: "App",
  keyListApp: (name: string, app: number | undefined) => `${name}${app ? ` (App ${app})` : ""}`,
  keyListAge: (days: number) => `${days} day${days === 1 ? "" : "s"} old`,
  keyListRotation: (op: string) => `rotation: in progress (${op})`,

  // Proving an App's key: what GitHub says about it
  proveNotAKey: "the file isn't a private key GitHub made",
  proveRefused: (appId: number) => `GitHub refused it as App ${appId}'s key`,
  proveAnsweredApp: (status: number) => `GitHub answered ${status} for the App`,
  proveAnotherApp: (found: string, appId: number) => `it is another App's key (App ${found}, taskbox.json says ${appId})`,
  proveMoreRights: "that App has more rights than Actions read. In its settings, Permissions, leave Actions: Read-only and nothing else",
  proveSubscribes: "that App subscribes to webhook events. Turn its webhook off",
  proveAnsweredInstallations: (status: number) => `GitHub answered ${status} for the App's installations`,
  proveOnlyOn: (repo: string) => `on ${repo} only`,
  proveNoList: "GitHub's answer for the App's installations had no list",
  proveNotInstalled: "that App isn't installed anywhere",
  proveInstalledOnce: (only: string) => `that App must be installed once, ${only}`,
  proveNoInstallationId: "GitHub's answer for the App's installation had no ID",
  proveInstalledSelected: (only: string) => `that App must be installed ${only}, as selected repositories`,
  proveAnsweredToken: (status: number) => `GitHub answered ${status} for a token`,
  proveNoToken: "GitHub's answer for a token had none",
  proveAnsweredRepos: (status: number) => `GitHub answered ${status} for the App's repositories`,
  proveInstalledOnly: (only: string) => `that App must be installed ${only}`,

  // Also shown for: the key keeper's folders and key files
  notAnAppId: "not an App ID",
  keysDirMissing: (dir: string) => `the folder for the GitHub App keys (${dir}) is missing`,
  keysDirNotPlain: (dir: string) => `the folder for the GitHub App keys (${dir}) isn't a plain folder`,
  keysDirWrongOwner: (dir: string) => `the folder for the GitHub App keys (${dir}) belongs to the wrong account, so the keys weren't moved`,
  keysDirReadable: (dir: string) => `the folder for the GitHub App keys (${dir}) can be read by other accounts, so the keys weren't moved`,
  aclUnreadable: (path: string) => `${path} can't be read for its ACL`,
  aclEntry: (path: string) => `${path} has an ACL entry`,
  placeNotAKey: "the key isn't one GitHub made",
  placeKeyThere: (id: number) => `a key for App ${id} is there already`,
  placeCouldntWrite: (why: string) => `the key couldn't be written (${why})`,
  promoteNoKey: (id: number) => `no key for App ${id} is waiting with the GitHub key keeper`,
  foldersNotAFolder: (path: string) => `${path} isn't a folder`,
  foldersChmodFailed: (flag: string, dir: string) => `chmod ${flag} failed on ${dir}`,

  // key rotate: making the new App and installing it
  rotateNoOwnApp: (role: string) => `This box keeps no ${role} of its own yet, so there is no key to rotate. Type taskbox connect github first.`,
  rotateNoKeyWithKeeper: (role: string, appId: number) => `${role} (App ${appId}) has no key with the GitHub key keeper. taskbox connect github makes a new App in its place.`,
  rotateConnectUnfinished: (role: string, slug: string) => `A connect left ${role} ${slug} unfinished. Type taskbox connect github to finish it, or taskbox op cancel to drop it, then rotate.`,
  rotateFinishingEarlier: (slug: string) => `The new App ${slug} was made by an earlier rotation and isn't in use yet: taskbox finishes it.`,
  rotateAppFallback: (appId: number) => `App ${appId}`,
  rotateStaysInUse: (role: string, app: string) => `${role} ${app} stays in use until the new App is proved.`,
  rotateChooseRepos: (repos: string) => `On the next page, choose Only select repositories, pick ${repos}, and click Install. Waiting up to 10 minutes.`,

  // key rotate: not rotated
  rotateEndedBeforeSwitch: "The rotation ended before it switched (its deadline, or op cancel). The old App is still in use.",
  rotateNotRotated: (why: string, slug: string, role: string) => `Not rotated: ${why}. The old App is still in use. The new App ${slug} is kept for the next try: taskbox key rotate ${role} finishes it, or taskbox op cancel drops it.`,
  rotateNotSwitched: (why: string, role: string) => `Not switched: ${why}. The old App is still in use; type taskbox key rotate ${role} again.`,

  // key rotate: switched and retiring the old App
  rotateSwitched: (role: string, slug: string) => `Switched: ${role} is now ${slug}. The loop takes it once no job runs.`,
  rotateOldSlugFallback: (appId: number) => `app-${appId}`,
  rotateSwitchedNotFinished: (slug: string, link: string, role: string, deleteLine: string) => `Switched, not finished: the old App ${slug} is still installed, and a copy of its key still works. Uninstall it on GitHub (${link}), or type taskbox key rotate ${role} again, which tries once more with its key. ${deleteLine}`,
  rotateOldUninstalled: (slug: string, deleteLine: string) => `The old App ${slug} is uninstalled, and its key is deleted from this box. ${deleteLine}`,
  rotateLeftNoKey: (slug: string, link: string, deleteLine: string) => `The old App ${slug} a rotation left installed has no key on this box to uninstall it with. Uninstall it on GitHub: ${link}. ${deleteLine}`,

  // key code: the controller hands the box its new App's code
  keyCodeShape: "a key code carries its op, its state and its code alone",
  keyCodeNamesOp: "a key code names its op",
  keyCodeNeedsState: "a key code carries its op's state",
  keyCodeOneCode: "a key code is one code",
  keyCodeNoRotation: "no key rotation by that op is open on this box",
  keyCodeAtBox: "that rotation takes its code at the box",
  keyCodeNotMaking: "the open rotation isn't making its App now",
  keyCodeWrongState: "that code doesn't carry this rotation's state",
  keyCodeTookAlready: "this rotation took its code already",
  keyCodeTaken: "The box took the code.",
  keyCodeNoAppInTime: "No App was made in time. The old App is still in use. Type taskbox key rotate again to start over.",

  // Also shown for: Tailscale rotation at the box
  tsLaunchctlExit: (code: number) => `launchctl exit ${code}`,
  tsPausedBefore: "paused before the rotation",
  // Also shown for: Tailscale's socket (taskbox check and the guard)
  tsSocketDirNotRoots: (dir: string) => `${dir} isn't a folder of root's`,
  tsSocketMissing: (dir: string) => `${dir} is missing`,
  tsSocketDirAccessNotTaken: (dir: string) => `${dir}'s access couldn't be taken away`,
  tsSocketNotRoots: (socket: string) => `${socket} isn't root's socket`,
  tsSocketAccessNotTaken: (socket: string) => `${socket}'s access couldn't be taken away`,
  tsSocketDirNotRootsAlone: (dir: string) => `${dir} doesn't read back as root's alone`,
  tsSocketNotRootsAlone: (socket: string) => `${socket} doesn't read back as root's alone`,
  tsSocketServiceName: "the service account's name isn't one taskbox reads",
  tsSocketDirAccessNotSet: (dir: string) => `${dir}'s access couldn't be set`,
  tsSocketAccessNotSet: (socket: string) => `${socket}'s access couldn't be set`,
  tsSocketDirReadBack: (dir: string, what: string) => `${dir} doesn't read back as root's at 700 with ${what}`,
  tsSocketReadBackLocked: "no entry, while a rotation holds it",
  tsSocketReadBackOpen: (service: string) => `one entry for ${service}`,
  tsSocketDirNotMode700: (dir: string) => `${dir} isn't root's folder at mode 700`,
  tsSocketDirAccessUnreadable: (dir: string) => `${dir}'s access can't be read`,
  tsSocketDirLetsIn: (dir: string, service: string) => `${dir} lets in others than ${service}`,

  // Tailscale rotation: checks before it starts
  tsAtBox: "An admin at the box is needed: there, as your admin user, type taskbox update, which signs the box in to Tailscale again.",
  tsStatusUnreadable: "Not rotated: Tailscale's status can't be read on the box. taskbox check's Tailscale row says why.",
  tsNotRunning: (state: string, atBox: string) => `Not rotated: Tailscale isn't running on the box (${state}), so there is no key to rotate. ${atBox}`,
  tsNotPinned: "Not rotated: the box's tailnet isn't pinned, so a sign-in to another tailnet couldn't be told apart. At the box, as your admin user, taskbox update pins it.",
  tsWrongTailnet: (tailnet: string, pin: string) => `Not rotated: the box is on the tailnet ${tailnet}, and it was pinned to ${pin}. Nothing changed. At the box: check the Tailscale row in taskbox check.`,

  // Tailscale rotation: draining the box
  tsCouldntDrain: (why: string) => `Not rotated: the box couldn't drain (${why}). Nothing changed.`,
  tsStoppingVms: "stopping the job VMs",
  tsEndedBeforeVms: "The rotation ended before the job VMs stopped. Nothing changed.",
  tsVmsDidntStop: "Not rotated: the job VMs didn't stop within 10 minutes. Nothing changed.",
  tsSocketNotLocked: (why: string) => `Not rotated: tailscaled's socket couldn't be locked (${why}). Nothing changed.`,
  tsNotRestarted: (why: string, atBox: string) => `Not rotated: tailscaled couldn't be restarted (${why}). ${atBox}`,
  tsDidntComeBack: (atBox: string) => `Not rotated: Tailscale didn't come back after its restart. ${atBox}`,
  tsStateNotCopied: (why: string) => `Not rotated: tailscaled's state couldn't be copied aside (${why}). Nothing changed.`,
  tsEndedNothingChanged: "The rotation ended. Nothing changed.",

  // Tailscale rotation: the sign-in
  tsNoLink: "Not rotated: Tailscale gave no sign-in link.",
  tsEndedBeforeApproved: "The rotation ended before the sign-in was approved.",
  tsNotApproved: "The sign-in wasn't approved within 10 minutes, and the link lapses.",
  tsNotOnline: "The box signed in, and wasn't online after 10 minutes.",
  tsSshNotOn: "The box signed in on its tailnet, and Tailscale SSH couldn't be turned on again.",
  tsRefused: "The box joined another tailnet; it has logged out of it.",

  // Tailscale rotation: done
  tsRotated: "Rotated: the box is back on its tailnet with a new node key.",
  tsRotatedSameKey: "The box is back on its tailnet. Tailscale kept its node key: the admin console's Machines page can expire the old one.",

  // Tailscale rotation: put back
  tsNoCopyOfState: "there was no copy of its state",
  tsKept: "The box is back on its tailnet with its old key. Type taskbox key rotate tailscale again when you're ready.",
  tsFailed: (atBox: string) => `The box's old sign-in couldn't be put back, so it is off the tailnet and can't be reached from away. ${atBox}`,

  // Also shown for: the page taskbox opens for GitHub (taskbox connect github)
  listenNotASetup: "not a setup",
  listenNoRole: "no role",
  listenNoOrg: "no org",
  listenNoAppName: "no App name",
  listenNoTokens: "no tokens",
  listenNoTime: "no time",
  listenBadOpen: "bad open",
  listenNoWatch: "no command to watch",
  listenBadSetup: (why: string) => `bad setup: ${why}`,
  listenNotFound: "Not found",
  listenAppMade: "The App is made. Go back to the terminal.",

  // Events (taskbox events)
  // Events: key rotation (taskbox events)
  rotateProvedEvent: (role: string, slug: string) => `The new ${role} ${slug} is installed and proved.`,
  rotateSwitchedEvent: (role: string, slug: string, from: number) => `${role} is now ${slug}, in place of App ${from}.`,
  rotateRetiredNotProvedEvent: (role: string, appId: number) => `The old ${role} (App ${appId}) couldn't be proved uninstalled, so its key is kept to try again.`,
  rotateRetiredEvent: (role: string, appId: number) => `The old ${role} (App ${appId}) is uninstalled, proved gone, and its key is deleted.`,

  tsUnfinishedNotRestoredEvent: "The Tailscale rotation ended unfinished, and its old sign-in couldn't be put back. An admin at the box is needed: taskbox update there.",
  tsUnfinishedRestoredEvent: "The Tailscale rotation ended unfinished, so the guard put back the box's old sign-in.",

  tsRotatedEvent: (newKey: string) => `The box signed in to Tailscale again, on its own tailnet${newKey}.`,
  tsRotatedEventNewKey: ", with a new node key",
  tsRefusedEvent: "The box joined another tailnet after its re-auth, so it logged out of Tailscale.",
  tsKeptEvent: "The rotation didn't finish, so the box signed in again with its old key, on its own tailnet.",
  tsFailedEvent: "The rotation didn't finish, and the box's old sign-in couldn't be put back: it is off the tailnet.",

  // Away: taskbox connect github, from the controller
  awayNoDetachOrTimeout: "From the controller, connect github runs while your browser makes the Apps, so it takes no --detach or --timeout.",
  awayTypeHelp: "Type taskbox help.",
  awayNoOrg: (box: string) => `${box} didn't say its org, so its Apps can't be made from here. Update taskbox on the box.`,
  awayNotConnected: (why: string) => `Not connected: ${why}`,
  awayStartedNoConnect: (box: string) => `${box} started no connect.`,
  awayConnecting: (box: string, op: string) => `Connecting ${box} (${op}): your browser makes and installs what is missing. Ctrl-C stops watching; taskbox op cancel ${op} --box ${box} cancels it.`,
  awayBrowserOpens: (url: string) => `Your browser opens ${url}.`,
  awayMakeAppOpens: (appName: string, org: string) => `Your browser opens GitHub to make ${appName}: click Create GitHub App. You need to be an owner of ${org}.`,
  awayNoAppMade: (role: string, box: string) => `No ${role} App was made. taskbox connect github --box ${box} finishes the connect.`,
  awayCantBeReached: "it can't be reached",
  awayDidntTakeCode: (box: string, why: string) => `${box} didn't take the code: ${why}`,
  awayConnectEnded: (state: string) => `The connect ${state}.`,
  awayConnectEndedWhy: (state: string, why: string) => `The connect ${state}: ${why}`,
  awaySignOut: "Sign out of GitHub in that browser window if it isn't your own session.",
  awayStoppedWatchingConnect: (op: string, box: string) => `Stopped watching. The connect carries on: taskbox op show ${op} -w --box ${box}.`,

  // Away: taskbox connect github, tidying what taskbox no longer has
  awayRetireCommit: (file: string) => `chore: remove ${file}, which taskbox no longer has`,
  awayRetiredFile: (path: string, repo: string) => `Removed ${path} from ${repo}: taskbox no longer has it.`,
  awayRetiredFileFailed: (path: string, repo: string, why: string) => `${path} in ${repo} wasn't removed (${why}). The next connect github tries again.`,
  awayRetiredVariable: (variable: string, repo: string) => `Removed the variable ${variable} from ${repo}: taskbox no longer has a hold lease.`,

  // Away: taskbox key rotate and key add approver, from the controller
  awayKeyTakesNothingMore: (verb: string, which: string) => `taskbox key ${verb} ${which} takes nothing more here: this controller makes what the box needs.`,
  awayKeyAddTakes: "taskbox key add takes approver.",
  awayKeyRotateTakes: "taskbox key rotate takes runner, source, approver or tailscale.",
  awayNotRotatedDot: (why: string) => `Not rotated: ${why}.`,
  awayKeyNoOrg: (box: string, which: string) => `${box} didn't say its org, so the new App can't be made from here. At the box: taskbox key rotate ${which}.`,
  awayKeepsOldKey: "This controller keeps signing with the old key until every box pins the new one. Once each box is confirmed, type taskbox key rotate approver again to finish.",
  awayRotated: "Rotated: every box pins the new approver key, and this controller signs with it now. The old key is deleted.",

  // Away: signing a request for a box
  awayBoxCantBeReached: (box: string) => `${box} can't be reached`,
  awayGaveNoNonce: (box: string, why: string) => `${box} gave no nonce: ${why}`,
  awayAnswerHadNone: "its answer had none",
  awayNonceMovedWhileSigning: (box: string) => `${box}'s nonce moved on while you signed (another signed request applied first), so it is signed once more.`,
  awayNonceMovedTwice: (box: string) => `${box}'s nonce moved on twice. Try again in a minute.`,

  // Away: rotating the approver key
  awayMakingKey: "Making the new approver key: Touch ID asks.",
  awayNotRotated: (why: string) => `Not rotated: ${why}`,
  awayNewKeyIs: (fp: string) => `The new key is ${fp}. The old key signs it in on each box: Touch ID asks for each.`,
  awayExit: (exit: number) => `exit ${exit}`,
  awayBoxState: (box: string, state: string) => `${box}: ${state}.`,
  awayWaitsForConfirm: (box: string, fp: string) => `waits for confirm. At ${box}, as your admin user: taskbox confirm, and check it shows ${fp}`,
  awayPinsAlready: "pins it already",
  awayKeepsOld: (state: string, why: string) => `${state}, and keeps the old key${why}`,
  awayKeepsOldWhy: (why: string) => ` (${why})`,

  // Away: adding a controller's approver key
  awayDidntTakeOffer: (box: string, why: string) => `${box} didn't take the offer: ${why}`,
  awayKeysCantBeRead: (box: string) => `${box}'s keys can't be read.`,
  awayPinsThisKey: (box: string) => `${box} pins this controller's key already.`,
  awayPinsAnotherKey: (box: string, fp: string) => `${box} pins another controller's key. On that controller: taskbox key add approver --box ${box}. Then at the box, as your admin user: taskbox confirm, and check it shows ${fp}.`,
  awayTrustApprover: (fp: string) => `At the box, as your admin user: taskbox key trust approver. Check its screen shows ${fp} before you type yes.`,
  awayPinsFp: (box: string, fp: string) => `${box} pins ${fp}.`,
  awayNotPinnedYet: (box: string, fp: string) => `${box} doesn't pin ${fp} yet. taskbox box add carries on from here when run again.`,
  awayNoOffer: (box: string) => `No controller offered a key to ${box} in the last hour. On the new controller: taskbox box add ${box}.`,
  awayHoldsNewKey: (box: string, fp: string) => `${box} holds a new controller's key, ${fp}. Approve it only if the new controller shows the same.`,
  awayNotApproved: (why: string) => `Not approved: ${why}`,
  awayBoxPinsItAlready: "The box pins it already.",
  awayApproved: (box: string, fp: string) => `Approved. At ${box}, as your admin user: taskbox confirm, and check it shows ${fp}.`,

  // Away: rotating the Tailscale key
  awayBoxStartedNoRotation: "the box started no rotation",
  awayTailscaleDrains: (box: string, op: string) => `${box} drains and stops its job VMs, then signs in to Tailscale again. Its op is ${op}; taskbox op show ${op} -w --box ${box} follows it.`,
  awayRotationEnded: (state: string, why: string) => `the rotation ${state}${why}`,
  awayRotationEndedWhy: (why: string) => `: ${why}`,
  awaySealedLinkBad: "the box's sealed link doesn't open with this request's key",
  awayTailscalePage: (box: string) => `Your browser opens Tailscale's page for ${box}: approve it there.`,
  awayNoSignInLink: (op: string, box: string) => `no sign-in link came within 20 minutes. The rotation carries on: taskbox op show ${op} -w --box ${box}`,

  // Away: rotating a GitHub App key
  awayBoxStartedNoRotationDot: "The box started no rotation.",
  awayNoAppMadeOldInUse: "No App was made. The old App is still in use.",
  awayBoxDidntTakeCode: (why: string) => `The box didn't take the code: ${why}`,
  awayRoleRotationEnded: (role: string, state: string) => `The ${role} rotation ${state}.`,
  awayStoppedWatchingRotation: (op: string, box: string) => `Stopped watching. The rotation carries on: taskbox op show ${op} -w --box ${box}.`,

  // Log lines
  logChildDidntStart: (op: string, message: string) => `the connect ${op}'s child didn't start: ${message}`,
  notASocket: (path: string) => `${path} is there and isn't a socket`,
  rotateChildDidntStartLog: (op: string, why: string) => `the rotation ${op}'s child didn't start: ${why}`,

  tsResumeFailedLog: (said: string) => `the box couldn't be resumed after the rotation: ${said}`,
  tsSocketNotReopenedLog: (why: string) => `tailscaled's socket wasn't opened to the service again: ${why}. The guard tries again each pass.`,
  tsSettledLog: (op: string, saying: string) => `settled the Tailscale rotation ${op}${saying}`,

  tslogSkippedLog: (mb: number) => `skipped ${mb} MB of tailscaled's log that grew faster than a pass reads`,
  tslogMovedLog: (file: string) => `moved tailscaled's log to ${file}`,
  tslogAsideLog: (file: string, restart: string) => `tailscaled's log could be read by every user, so it was moved to ${file} for root only, and a new one made${restart}`,
  tslogRestarted: "; tailscaled restarted to open it",
  tslogNotRestarted: "; tailscaled didn't restart, so it writes to the old file until it does",
} as const;
