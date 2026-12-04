# The engine

`src/engine/` is the state machine the Mac app and the CLI both run. It is pure: no files, clock, network or processes. The shell around it (not built yet) reads the world, sends events, and does the effects it hands back.

## The model

One Mac's model holds eight dimensions:

- **Stored**, written by this Mac only: Install (with Updating's four phases and setup's ten steps), Admission, each Item, and Pairing with each Mac.
- **Observed**: Session (macOS's) and Reach (this Mac's view of each paired Mac).
- **Computed** fresh from the model, never stored: Capacity and Health.

`stored(model)` is what the shell writes to disk. Facts (VMs, RAM, failing checks, heartbeat, tailnet) come in as `facts` events and are never stored.

## Changing it

`step(model, event, now)` is the only way to change a model. It returns `{ model, effects, fired, refused? }`.

1. A command (a person's or a peer's request) must come from this Mac, or from a paired Mac with its pinned key, signed within 5 min. An engine running as another user than the box's takes nothing.
2. The event fires the first declared row in `tables.ts` that leaves the current state and whose guard passes. A row may fire other declared rows (Pause now cancels what runs through W9 and W10).
3. Every row with a `tick` trigger whose guard passes then fires, so automatic moves follow at once: a start when there is room, a timeout, an update at the first idle moment.
4. The 14 invariants are checked on the result. A step that would break one is refused, and the model is left as it was.

A refused step returns the reason. A person's request that doesn't apply now ("already paused by mac-b") is logged. A fact the table doesn't declare is logged as a bug.

Time is always passed in. Staleness (40 s), lost contact (3 min), leases, the 3-minute proof, the 24-hour wait and the pairing code's 5 minutes are all judged against `now`.

## Showing it

`view(model, now)` gives this Mac's headline, each paired Mac's headline, what needs a person, and the alarms. Each headline is one of nine words: Setting up, Ready, Running, Paused, Updating, Removing, Needs you, Waiting for login, Offline. `status(model, now)` is the answer a box gives its peers; each peer derives its headline from it.

## Tests

`test/engine-*.test.ts`: every transition and guard, every invariant (and attempts to break it), the failure walks (crash, power cut, network split, full disk, an update failing midway, a VM leak, two Macs deciding at once, the account renamed, demoted or removed), and random events checked against the invariants after each one.

## The shell

`src/shell/` runs the engine. `taskbox agent run` is the background process: a per-user LaunchAgent, no root. It owns the one model, saved atomically in `~/Library/Application Support/taskbox/state.json` before any effect runs, and recovers at each start through `agent-started`. Each turn (5 s) it sends facts and a tick; every 15 s it reads each paired Mac. Work effects go to executors (`src/shell/effects.ts`); the rest are the shell's. The CLI (`src/shell/main.ts`) is a thin client on a 0700 socket that only the same uid may use. Macs talk HTTP on port 47821 only over the tailnet, so WireGuard encrypts it: the agent listens on its tailnet address alone, and answers and sends only to tailnet addresses. Every body is signed by the sender's Secure Enclave device key. A running item whose VM, runner or process ends by itself fails at once as `lost: <reason>` (`item-lost`).
