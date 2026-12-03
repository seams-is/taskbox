# taskbox's words

Everything taskbox prints lives in this folder, one file per part of taskbox:

- `common.ts`: Shared lines: bugs, reports and the labels of the Now / Did / Next record, which only --json shows.
- `cli.ts`: The command line: help, usage errors, did you mean, versions, admin password.
- `status.ts`: Status, status -w and taskbox check.
- `setup.ts`: Setting up and removing taskbox: install, accounts, remove.
- `update.ts`: Updates, rollback and the upgrade to v3.
- `jobs.ts`: Jobs, VMs, images, tools and sizes.
- `availability.ts`: Pause, resume, drain, stop and start.
- `workspaces.ts`: Workspaces and screen access.
- `guard.ts`: The guard: requests, safety checks, the event log and its logs.
- `settings.ts`: Settings and confirm.
- `github.ts`: GitHub: connecting the Apps, the App keys and the key keeper.
- `controller.ts`: The controller: pairing, boxes from away, notifications, setup.
- `release.ts`: Signing and verifying releases.
- `tui.ts`: The live screen a bare taskbox opens at a terminal.

Each entry is a line of text, or a small function when the line shows a value, such as a version or a time. Edit the words freely. Keep each `${...}` part, since that is where taskbox puts the value.

The name of each entry says when it shows. Lines grouped under a comment show in the same place.

## Words the code still reads

A few lines are also recognised by their words. `test/copy-couplings.test.ts` names them, and CI fails if an edit breaks one. Text output reads the Now / Did / Next record by its words too (`src/help.ts`): a Did line that starts with "Nothing" is left out, a next step that starts with "Nothing to do." or "Nothing to do:" shows without those words, and a next step that is a bare `taskbox ...` command shows as "Type taskbox ....". One more: in `taskbox check`, a failing row whose fix contains "Nothing to do" or "Waits by itself" is listed under waits, not under things to do (`src/away.ts`).
