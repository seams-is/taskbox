# The engine

`src/engine/` is the state machine the Mac app and the CLI both run. It is pure: no files, clock, network or processes. The shell around it (`src/shell/`) reads the world, sends events, and does the effects it hands back.

## The model

One Mac's model holds nine dimensions:

- **Stored**, written by this Mac only: Install (with setup's eight steps; Sparkle updates the app, and the agent restarts on it once no work runs), Admission, each Item, each Service, and each Machine (requested, ready, released; provider `paired`).
- **Observed**: macOS's login state and Reach (this Mac's view of each paired Mac).
- **Computed** fresh from the model, never stored: Capacity and Health, and each offered service's state.

`stored(model)` is what the shell writes to disk. Facts (VMs, RAM, failing checks, heartbeat, network) come in as `facts` events and are never stored.

## Setup and services

Setup is eight steps, each starting once the one before is done or skipped (`SETUP_AFTER`, invariant 21):

- **Installer**, then **offers**: what this Mac shares.
- **Account**: the account taskbox runs as, confirmed once.
- **Whole-Mac account**: a separate account that whole-Mac work runs in, never taskbox's own (invariant 22); skipped without host jobs.
- **Checks**: this Mac's settings, read and never changed (macOS 26 or later; FileVault's effect is said, never raised).
- **Tailscale** (recommended and optional: offered, with and without it, and opened only when chosen; skipped, Macs pair directly), then the **background process**, then **pairing** (offered, never required).

Once the person has answered offers and the two accounts, each turn judges any step not done again, so it ticks off by itself. Install moves to Installed (I2) when the steps are done or skipped, and only then can the Mac pair.

What a service needs beyond setup (Tart for VM jobs, the GitHub connection for GitHub jobs) is in `settings.needs`, judged by the shell each turn (row RQ) and never holding setup or another service. Connecting GitHub is rows too (GH1-GH6): a person here asks (`connect-github`), the browser makes the App, the engine checks and keeps it or says what happened and what to do. `taskbox connect github` and the app's Connect GitHub send the same command and follow the engine's state.

Each offered service (VM jobs, host jobs, GitHub jobs) is computed as Waiting for setup, Active, Error or Paused; work starts only on an Active one. Free space is a check read every turn as macOS counts it: below the limit VM jobs and GitHub jobs wait with the numbers and one action, and below the hard floor the newest work is ended. Each problem is said once: a service's own check on its row, a Mac's own check as the headline's one reason. What a person must act on is under Needs you, with its one action. Host jobs and whole-Mac workspaces from a paired Mac start like any other work: pairing is the consent.

A warm VM, standing by for a GitHub job, exists only while GitHub jobs are offered, connected and answering, and no whole-Mac workspace waits or runs (WV3). An image downloads once per Mac for every job and warm VM that wants it, judged by progress and never by a clock.

## Changing it

`step(model, event, now)` is the only way to change a model. It returns `{ model, effects, fired, storedChanged, refused? }`; the shell saves only when `storedChanged`.

1. A command (a person's or a peer's request) must come from this Mac, or from a paired Mac with its pinned key, signed within 5 min. `SENDERS` (types.ts) lists each command and who may send it: some only this Mac, the rest a paired Mac too. Anything else is a fact, which only this Mac's own observers and executors report: the engine refuses one sent over the socket or from another Mac. Every machine is named by its id, `machine_` and a hash of its device key (`ids.ts`), so a changed key is a new machine and its old row shows offline; a name is only for display. A person is `person_` and a hash of their first person key. `may()` in engine.ts is the one check of who may send what. An engine running as another user than this Mac's account takes nothing. Approving a pairing, setting up again, removing, choosing the whole-Mac account (B.wholeMac; setup's first yes names it with the offers, so the person is asked once), and a change of settings that lowers safety (an offer turned on, No secrets or Private turned off, a cap raised: B.offers, code `needs-person`), and sending health and log to a collector (B.export: `taskbox export URL`) also need a person's yes: a signature by the Mac's person key, which Taskbox.app makes in the Secure Enclave on every Mac, keeps in its own keychain group (never a file), and uses only after Touch ID or the Mac's login password. The shell checks it (src/shell/person.ts) and alone sets `by.person`; no socket or flag stands in for it.
2. The event fires the first declared row in `tables.ts` (every row, with a diagram per dimension: [state-machine.md](state-machine.md)) that leaves the current state and whose guard passes. A row may fire other declared rows (Pause now cancels what runs through W9 and W10).
3. Every row with a `tick` trigger whose guard passes then fires, so automatic moves follow at once: a start when there is room, a timeout, an update at the first idle moment.
4. The 22 invariants ([state-machine.md](state-machine.md)) are checked on the result. A step that would break one is refused, and the model is left as it was.

Finished work is kept for a time, then pruned by the engine's own rows: a finished job's folder (code, log, outputs) 7 days after it ends, a private job's 24 h (`W.files`); its record 30 days, and at most 5,000 finished jobs, oldest first, and a closed service's record 30 days (`B.prune`). Pruning is the only way anything leaves the model (invariants 2 and 20); each folder that goes is a `remove-folder` effect the shell carries out.

A refused step returns the reason. A person's request that doesn't apply now ("already paused by mac-b") is logged. A fact the table doesn't declare is logged as a bug.

Time is always passed in. Staleness (40 s), lost contact (3 min), leases, the 3-minute proof, the 24-hour wait and the pairing code's 5 minutes are all judged against `now`.

## Showing it

`view(model, now)` gives this Mac's headline, each paired Mac's headline, what needs a person, and the alarms. Each headline is one of ten words: Setting up, Ready, Running, Paused, Updating, Removing, Needs you, Waiting for login, Offline, Stopped (a paired Mac that said it quit, until it answers again). `status(model, now)` is the answer a Mac gives its peers; each peer derives its headline from it.

## Tests

`test/engine-*.test.ts`: every transition and guard, every invariant (and attempts to break it), the failure walks (crash, power cut, network split, full disk, a VM leak, two Macs deciding at once, the account renamed, demoted or removed), and random events checked against the invariants after each one.

## The shell

`src/shell/` runs the engine. `taskbox agent run` is the background process: a per-user LaunchAgent, no root. It owns the one model, saved atomically in `~/Library/Application Support/taskbox/state.json` before any effect runs (the copy before each save stays as `state.prev.json`), and recovers at each start through `agent-started`. A state file it can't read is kept aside as `state.damaged-TIME.json`; the state comes from the copy before it, or starts afresh, and the person is told once in the activity feed; taskbox deletes the kept file after 30 days. Each turn (5 s) it sends facts and a tick; every 15 s it reads each paired Mac and Tailscale's status (each turn while a failed read is in doubt). One timer runs all of it, and `ps` runs only while a VM does. No step for 15 s while the turns run means the Mac slept: `woke` comes first, moving every lease on by the sleep (invariant 19), and paired Macs are judged lost only by time this Mac was awake. A status answer carries open items and those finished in the last 24 h (at most 200), with a count of the rest; the `items` op pages through older ones (`taskbox job list --all`). Work effects go to executors (`src/shell/effects.ts`); the rest are the shell's. The CLI (`src/shell/main.ts`) is a thin client on a 0700 socket that only the same uid may use; what only Taskbox.app sends (a person's yes, an ask's answer) it takes only from Taskbox.app, by the caller's code signature (`src/shell/security.ts`). The GitHub App's private key is a login keychain item only the agent reads. Macs talk on port 47821 only over a network (`src/shell/network.ts`: reach, encryption, discovery, liveness, setup and the ranges VMs never reach). Over Tailscale (`tailnet.ts`, when installed) it is plain HTTP inside WireGuard, on the tailnet address alone. The direct path (`direct.ts`, always there) is HTTPS on each LAN address (never loopback, a tunnel or a VM bridge) to an address typed or learned at pairing; each side pins the other's certificate (`tls.ts`: TLS 1.3 with X25519MLKEM768 only, a software P-256 key in a 0600 file, bound to the device key by a statement it signs, sent in `/v1/hello` and the pairing ask, so the pairing code covers it), and a Mac with a pinned certificate is only ever sent pinned HTTPS. Its listener runs only while a Mac is paired directly or Add a Mac is open, answers only other machines on a subnet this Mac is directly on, and takes a pairing ask only while Add a Mac (or `taskbox pair`) is open, showing the asker's address beside the code. A paired Mac seen at a new address is kept there once a read pinned to its certificate proves it. A TLS key file that can't be read turns off only the direct path (check `tls-key`); Make a new TLS key (`taskbox tls reset`) sets it aside, restarts with a new one and names the Macs to pair again. Plain HTTP goes only to an address Tailscale is up for and lists. On a Mac without Tailscale, or that chose Without Tailscale, while Add a Mac is open it advertises `_taskbox._tcp` on its LAN interfaces and lists the Macs that do and answer hello with the name they advertise, at most 32, each with its address (`bonjour.ts`, through `Taskbox --bonjour`); without the helper it finds no one, and an address is typed. macOS's Local Network permission (`lan.ts`) is raised only by a dial the person starts (an address, or a name resolved first), after one line saying why; the first dial refused waits for Allow and is tried once more, and nothing is taken as denied. Every body is signed by the sender's Secure Enclave device key. The agent keeps its own health from its start (`src/shell/telemetry.ts`, OpenTelemetry's names): each job that ends is counted as a step applies it, the rest is read from the model and the process when `about` asks, and three checks warn without holding work (`taskbox-memory`, `app-memory`, `job-stuck`). A running item whose VM, runner or process ends by itself fails at once as `lost: <reason>` (`item-lost`). A job's checklist (`item-progress`: taskbox's setup steps, then the `::taskbox-step::` lines its executor reads, `src/shell/work/progress.ts`) is observed and never stored, moves no state, and reaches peers as the current step and percentage only; the full list comes with the log. A private item (`run --private`, or a Mac offering `private`) shows every Mac only that it runs, its size, who sent it and how far it has got (invariant 18); only the Mac that sent it reads its log and outputs, its command and variables leave the disk as it starts, its log once read to the end and its outputs once the sender says they arrived (`outputs-got`), and its folder 24 h after it ends. A Mac offering `private` takes only taskbox's random ids (`RANDOM_ID`).

## Post-quantum

| What | Algorithm | Post-quantum |
| --- | --- | --- |
| Connections between Macs (direct path) | TLS 1.3, X25519MLKEM768 only | yes |
| Tailscale between devices | the user's Tailscale | as Tailscale is |
| Device key, TLS certificates, release signer | P-256 | not yet |
| App updates | Sparkle Ed25519 plus Developer ID | waits on Sparkle and Apple |

Plan: post-quantum signing keys once what they sign supports it; the Secure Enclave has ML-DSA from macOS 26 (CryptoKit `SecureEnclave.MLDSA65`).

## State outside the engine

A few things live in the shell, not the model, each for a reason:

- **The shell's record** (`ShellRecord`, saved in the same atomic `state.json`): each paired Mac's address, and the agent's crash restarts and boot. The person key and its pin are Taskbox.app's alone, in its own keychain group; the agent asks the app for the key (`Taskbox --person-key`), and a key that isn't the pinned one approves nothing until the person accepts it in the app (check `person-key`). A person key that moves from a file into the app's keychain hands over once, with Touch ID: each paired Mac re-pins only on a statement its pinned person key signed, from the device key it pinned (P8, invariant 24; src/shell/handover.ts). Addresses come from the network, not from a transition; restarts feed the Health facts.
- **A pairing's nonces**, in memory for 5 min. The engine keeps the keys and code (P1); a restart drops the nonces, and the person pairs again.
- **A change the CLI asked the person for** (`ask-person`), in memory only, one at a time, for 2 min: Taskbox shows macOS's Touch ID or password sheet and answers with the proof (`answer-ask`).
- **A service's tunnel token**, in memory only, so it is never on disk. A restart fails the service as interrupted (SV14).
- **The account binding** (`binding.json`): the pkg's root-owned record of this Mac's one account, read at setup. The engine keeps the account it confirmed.
- **The order of setup's steps** (`src/shell/setup.ts`): the engine records each step's state; a rerun resumes at the first step not done.
- **Each item's order** (`items/ID/payload.json`, with its code's archive): written before the submit is applied and deleted if it's refused. Its secrets go once it runs or ends. Executors keep their own records of what runs (`work/`), and `agent-started` reconciles them.

None of these can move a state by itself: each reaches the model only as an event.

## Services

`taskbox serve DIR|REPO@REF PORT` gives a server a public URL for a set time (default 1 h, at most 24 h). Its states: Starting, Live, Closing, Closed, Failed (`SV1` to `SV15`). It starts at once or says why not; there is no waiting. Its image's download, if one is needed, is judged by progress as a job's is (`service-beat`), and its 5 minutes to go live count from its VM's start. Its time counts from when it goes live: what Starting takes is given back (`SV.wait`). It runs in a fresh Linux VM behind Softnet, never on the Mac itself, with cloudflared (pinned by hash, fetched inside the VM) beside it: a Cloudflare quick tunnel by default, or your own domain with a tunnel token. Invariants 15 to 17: a service never outlives its time; a tokened one is never on a no-secrets Mac (turning no-secrets on closes it); Live needs a check from outside that passed within 2 min. The token stays in the agent's memory, never on disk. Every Mac lists services (`taskbox services`) and can close or extend them (`taskbox close ID`, `taskbox extend ID 30m`).
