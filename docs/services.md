# Services

A Mac's own setup makes it a taskbox peer. What it offers its paired Macs is a set of **services**, each with its own setup and its own state. A service never blocks the Mac's setup or another service. The app and the CLI can do the same things, and neither sends you to the other.

## 1. Service types

| Type | What it is | Setup requirements (who satisfies them) |
|---|---|---|
| `linux` | Jobs in fresh Linux VMs | Tart downloaded and checked (automatic). Softnet in place (automatic; if missing, **Reinstall taskbox**: a person, one admin approval). |
| `macos` | Jobs in fresh macOS VMs | As `linux`, and macOS 26 or later (a person: **Open Software Update**). The image comes with the first job (automatic). |
| `host` | Commands on this Mac, as its account | None beyond the Mac's setup. Each job from a Mac set to "ask" is approved by a person (Touch ID), at run time, not setup. |
| `whole-mac` | A whole-Mac workspace for GPU- or memory-heavy apps | As `host`, and Screen Sharing or Remote Login on, shown as a check, never changed (a person: **Open Sharing settings**). |
| `github` | GitHub Actions jobs, each in a fresh VM | `linux` or `macos` active. The set's GitHub connection (a person, once per account, in the browser: **Connect GitHub**). The pinned actions runner downloaded and checked (automatic). |
| `urls` | Public URLs for a server in its own Linux VM | `linux` active. cloudflared is fetched inside each VM (automatic). An own domain's tunnel token comes with each `serve`, not setup. |

`no-secrets` stays a setting of the Mac (or of one job), not a service.

### GitHub: one connection for the set, any kind of account

- **Connect once, on any one Mac.** That Mac (the *GitHub holder*) makes the App and keeps its key; the key never leaves it. Each Mac whose `github` service is active keeps one ready one-job runner of each kind it offers, in a fresh VM (`keepWarm`, as today). For each one it asks the holder, over the signed peer channel, for a just-in-time runner config; the holder mints it and sends it back. The runner deletes the config once it starts, takes one job, and its VM is deleted.
- **What this costs:** the holder can't see the queue, so it doesn't place jobs. GitHub hands each queued job to whichever ready runner matches its labels; placement across Macs is just each Mac keeping its own. A personal account's runners are repo-level, so a Mac keeps one ready runner per repo and kind: one repo by default keeps that small.
- **The person picks the account first, with no placeholder to copy.** `taskbox connect github` takes no argument: the app shows a field, the CLI prompts ("Which GitHub account's repos should this run? Your user name or an organisation:"). Before any browser opens, `GET /users/NAME` confirms the account exists and gives its `type` (`User` or `Organization`); a name that isn't found is refused there. The manifest then goes to `github.com/settings/apps/new` or `github.com/organizations/NAME/settings/apps/new`, so the private App is owned by the account it serves.
- **A mismatch is caught at once, and nothing is left stray.** If GitHub still hands back an App owned by another account, taskbox refuses it and says it's still on GitHub: "This App belongs to your personal account, so it can't run jobs for acme. It's still on GitHub: delete it at https://github.com/settings/apps/SLUG/advanced, then connect again, choosing acme." GitHub's API can't delete an App, so the exact link is the fix.
- **Several accounts:** connect once per account (a private App installs only on its owner). The holder keeps one App per account; all are on the same holder.
- **Runners:** registered so that only the repos the person picked can use them (see Permissions and scope below).
- **Holder offline:** runners already registered still take jobs; once they're used, no new ones are minted and queued jobs wait in GitHub (it cancels them after 24 h). Every Mac's `github` row says "Waiting for mac-a, offline since 10:02" with one action, **Connect GitHub here**: the browser makes a new App on this Mac, and the old App's delete page opens. While the holder is online, the same action moves the key to the new Mac over the signed channel (approved with Touch ID on both) and deletes it on the old one: no browser.
- **Not shared keys:** copying the key to every GitHub Mac removes the single holder but puts the App's rights on every disk, and a lost Mac means revoking it everywhere. One holder, with a one-action takeover, is simpler and smaller to lose. A public App shared by every taskbox user needs a server holding its key, so it's out.

What changes in the code: `ORG` and `connectGithub(d, org)` in `setup/github.ts` lose the argument; `GithubRecord { org }` becomes `{ account, type: "org" | "user" }`, a list; `newAppUrl` and `startPage` choose the URL by type; `conversionProblem` and `installationProblem` accept `User` when it matches the chosen account; `PERMISSIONS.runner` drops `contents: read`, with `administration: write` in place of the org right where repo-level runners are used; `jit` passes the taskbox group's id, not `runner_group_id: 1`, and is asked for over the peer channel by the other Macs; `hub.ts`'s `jit` and `deleteRunner` use `/repos/...` for users; every "taskbox connect github ORG" string goes.

### GitHub permissions and scope

The App asks for one right, runner registration, plus metadata. The person sees, in the app and the CLI, before anything is made: the account, the repos, each right in one line, and "Each job's own rights come from its workflow's `permissions:`; this App never reads code, secrets or settings." The default is **one repo**; more can be added on the App's Configure page later, and taskbox shows the new list.

| Right | Why | Worst case, if the key leaks | Narrower? |
|---|---|---|---|
| `metadata: read` | Every App has it | Names and settings of the selected repos | No (GitHub's) |
| `organization_self_hosted_runners: write` (orgs) | Make and delete one-job runners, and the taskbox runner group | Add or remove runners and groups anywhere in the org, so a rogue runner could take any repo's jobs that the groups allow | Only if a runner group can limit it, below |
| `administration: write` (personal accounts, Free orgs) | Repo-level runners, the only kind a personal account has | Change the selected repos' settings, even delete them | Scoped to the selected repos, but broad inside them |
| `contents: read` (asked today) | Nothing: taskbox never reads code through the API; the no-secrets check reads the runner's own log | Read the selected repos' code | **Dropped** |

**A job's own rights** come from its workflow's `permissions:` block, as the job's `GITHUB_TOKEN`, which GitHub enforces. The App plays no part in them.

**Which repos really reach the Mac.** An org-level runner serves every repo its runner group allows; the App's "selected repositories" doesn't limit it. Today's runners join group 1, the org's default group, which every private repo in the org may use. So the selection must be enforced by GitHub, not assumed:

- **An org on GitHub Team or Enterprise:** taskbox makes a runner group `taskbox`, limited to exactly the selected repos (same `organization_self_hosted_runners` right), and registers every runner there. It keeps the group's list equal to the installation's.
- **A Free org or a personal account:** Free orgs can't make runner groups, and personal accounts have no org runners, so runners are repo-level on the selected repos, which needs `administration: write`.

**Public repos and forks.** A self-hosted runner on a public repo can be given code from anyone's fork pull request. By default taskbox refuses public repos: the account page lists them greyed with the reason, and a runner group never allows them (GitHub's own default). A person can allow a public repo by name, and its jobs then run only on Macs set to no secrets; the page says to keep GitHub's "require approval for fork pull requests" on (reading that setting would need another right, so taskbox doesn't check it).

### Ruled out

- **A long-lived runner on the Mac:** jobs would share one machine instead of each getting a fresh VM.
- **A personal access token:** it acts as the person, with their rights, expires, and is pasted by hand.

## 2. Mac setup vs service setup

The Mac's setup is only: installer, account, checks, Tailscale, the background agent, and pairing (offered at the end, never required). When it's done the Mac is **Ready**, even if every service still waits. Choosing services is a question in the setup window, not a step: the answer is saved at once and each chosen service starts its own setup. Turning a service on later starts its setup the same way.

## 3. States and transitions

A service the Mac doesn't offer has no state; it isn't listed. One that's offered is in one of four:

| State | Means | Shown as |
|---|---|---|
| waiting for setup | a requirement isn't met yet | **Waiting for setup**: the requirement, and its action |
| active | every requirement met, takes work | **Active** |
| error | a check that blocks it fails, or GitHub refuses the key | **Error**: what happened, and its action |
| paused | a person paused it (or the whole Mac) | **Paused by mac-b, since 10:02** |

Moves: turned on → waiting for setup, or straight to active when nothing is missing; a requirement met → active once all are; a check fails → error, and back when it passes; pause → paused, resume → whatever the requirements and checks say; turned off → gone (running work finishes; its warm or waiting VMs stop, as today in `set-offers`).

In the engine:

- **Stored**: `settings.offers` becomes `settings.services: Record<ServiceType, { on: boolean; paused?: { by: string; since: number }; needs: Record<Requirement, { state: StepState; detail?: string }> }>`. `SETUP_STEPS` drops `offers`, `tools` and `github`; I2 no longer waits on them.
- **Computed**, like Health, never stored: each service's state from `on`, `paused`, `needs`, the Mac's admission, and the failing checks that block it (`CHECK_INFO.blocks` gains the service types).
- **Events**: `set-offers` takes the service list; new commands `pause-service` and `resume-service { type }`; new fact `requirement { type, need, state, detail }` in place of `setup-step` for service needs; `github-holder { account, type }` for the holder.
- **Invariants**: 18, work starts only on an active service of its type (`canStart` and `offerProblem` read it); 19, nothing in a service holds Install in `setting-up`; 20, the JIT config for a GitHub job is never stored after its runner starts.
- **View**: `view` gives each service's row (type, state word, detail, one action); `status` adds `services` to `StatusAnswer`, so peers show them. A waiting or error service adds a line to "Needs you"; the Mac's headline stays one of the nine words.

## 4. App and CLI, one to one

Where a person must confirm (approve, deny, a pairing's code, removal), the CLI asks Taskbox.app to show its Touch ID sheet on this Mac and waits for the answer, so the CLI finishes the action itself. ✓ exists today, ✗ missing.

| Action | App | CLI |
|---|---|---|
| Set up this Mac | Set up… window ✓ | `taskbox setup` ✓ |
| Choose services | Setup window; Settings switches ✓ | `taskbox offer LIST` ✓ |
| Service status, next action | Service rows with one button ✗ | `taskbox service` ✗ |
| Pause or resume one service | Row: Pause / Resume ✗ | `taskbox service pause\|resume TYPE [MAC]` ✗ |
| Pause or resume a Mac | Pause / Resume ✓ | `taskbox pause\|resume [MAC]` ✓ |
| Connect GitHub (or take it over) | **Connect GitHub** button, same manifest flow in the browser ✗ | `taskbox connect github` (ORG argument today) |
| Disconnect GitHub | Row: Disconnect ✗ | `taskbox disconnect github` ✗ |
| Pair | Add a Mac… ✓ | `taskbox pair HOST` ✓ |
| Confirm a pairing's code | Confirm ✓ | `taskbox pair confirm MAC CODE` ✗ (refused today) |
| Cancel a pairing | Cancel ✓ | `taskbox pair cancel MAC` ✓ |
| Unpair, or forget a changed key | Mac row: Unpair ✗ | `taskbox unpair MAC` ✓ |
| Approve or deny work | Approve / Deny ✓ | `taskbox approve\|deny ID` ✗ (refused today) |
| Host work from a Mac: ask or allow | Mac row: Always allow ✗ | `taskbox allow MAC ask\|allow` ✗ |
| Run a job, or hold a whole Mac | New Job… window: folder, kind, command, Mac ✗ | `taskbox run` ✓ |
| History: jobs and URLs, finished ones too | History window ✗ (live ones only) | `taskbox job list`, `taskbox services` ✓ |
| A job's log, outputs | History: Log, Save Outputs… ✗ | `taskbox job logs\|outputs` ✓ |
| Cancel a job, end a workspace | Job row: Cancel / End ✗ | `taskbox job cancel\|end` ✓ |
| Serve a public URL | Serve… window ✗ | `taskbox serve` ✓ |
| Extend or close a URL | Extend / Close ✓ | `taskbox extend\|close ID` ✓ |
| Checks and fixes | Needs you rows ✓ | `taskbox check` ✓ |
| Log | Show the log ✓ (on errors only) | `taskbox log` ✓ |
| Update, cancel an update | Update… ✓; Cancel ✗ | `taskbox update` ✓; `--cancel` ✗ |
| Roll back | Go back to vX… ✗ | `taskbox rollback` ✓ |
| Version | About Taskbox ✗ | `taskbox version` ✓ |
| Remove | Remove… ✓ | `taskbox remove` ✗ (refused today) |

## 5. No dead ends

- Each waiting or error service shows **one** next action: a button in the app, the same action as a command in the CLI (`taskbox connect github`, `taskbox check`). "Run taskbox setup again" is never the instruction; a step that waits on the outside world is judged again each turn and ticks off by itself.
- No message names the other front end. Actions.swift's "in Terminal: taskbox connect github ORG" and main.ts's "open the taskbox menu" lines go.
- Unknown flags and commands are refused, naming the nearest valid one: `taskbox setup --ofer vm` → "taskbox setup has no --ofer. Did you mean --offer?" Each command declares its flags; `parse` checks against them.

## 6. Changes, in build order

1. **Unknown flags and commands refused**, with the nearest valid one (`parse` plus a per-command flag list).
2. **The GitHub App owned by the right account, with fewer rights and exact scope**: `contents: read` dropped; runners join a `taskbox` group limited to the selected repos where the plan allows (repo-level runners otherwise come in step 7); public repos refused by default; the rights and repos shown before anything is made; no placeholder is ever printed (setup's "taskbox connect github ORG" hint goes); the app and the CLI ask for the account; `GET /users/NAME` checks it exists and its type before the browser opens; the URL follows the type; a refused App is reported as still on GitHub, with its delete link.
3. **Setup never stops on a service**: I2 ignores `github` and `tools`; their waits move to "Needs you" with one action; pairing is reached.
4. **Connect GitHub in the app**: a button that runs `connectGithub` through the agent, the browser doing the rest; Actions.swift's Terminal text goes.
5. **The CLI asks the app for Touch ID**: approve, deny, pair confirm, remove.
6. **Service state in the engine**: `settings.services`, `requirement`, `pause-service`, invariants 18 to 20, view rows, `StatusAnswer.services`; `taskbox service` and the app's rows.
7. **GitHub for the set**: no ORG argument; personal accounts with repo-level runners; one holder that mints JIT configs for its peers' ready runners; takeover and moving the key.
8. **The app's missing windows**: New Job, History (logs, outputs, cancel, end), Serve, Unpair, Always allow, Roll back, Cancel update.

## 7. Open questions

1. **The word "service".** The engine's `Service` (SV1 to SV14) and `taskbox services` mean a public URL today. *Recommend:* rename those to "URLs" (`taskbox urls`, `Url` in the engine); "service" means a service type from here on.
2. **The CLI with no one at the screen** (over ssh). The Touch ID sheet can't be answered there. *Recommend:* fall back to the Mac's login password typed in the terminal, checked by macOS (the same proof the app accepts); if that can't be done without a helper, the CLI says so and the action waits in "Needs you".
3. **Free orgs and personal accounts need `administration: write`** for exact scope (repo-level runners), and it covers far more than runners. The alternative for Free orgs is the default group, which lets every private repo in the org reach the Mac. *Recommend:* repo-level with `administration: write` on one selected repo by default, shown plainly before the App is made; orgs on Team or Enterprise use the `taskbox` runner group and never ask for it.
4. **Per-service pause beside the Mac-wide pause.** *Recommend:* keep both: Pause on a Mac pauses every service (the existing admission, with its generation); Pause on a row pauses one.
5. **Macs connected to GitHub in rc.2, one App each.** *Recommend:* the first to upgrade becomes the holder for its account; the others show "GitHub is now held by mac-a", with a link to delete their App.
