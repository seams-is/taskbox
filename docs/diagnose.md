# Diagnosing a Mac

Run these from any paired Mac, or on the Mac itself without `MAC`. Each answers with `--json`. Pairing is the consent: a paired Mac may read another, and each read or action is a line in that Mac's log (`exec` and `vm stop` also show in its menu).

Start with these three, in this order, for any Mac:

```
taskbox status MAC --json        its word, work, services and what needs you
taskbox about MAC --json         which taskbox runs, since when and why, launchd, the app and CLI, Tart, disk, memory, Tailscale
taskbox log MAC --json           the last 100 lines of taskbox's own log
```

Then by what the Mac shows:

| It shows | Run, in order |
|---|---|
| Offline or lost contact | `status` here (when it last answered), then at that Mac: `about` (launchd state, Tailscale and its address) |
| An old version after an update | `about MAC --json`: `version` is what runs, `app.version` what's installed, `started.why` whether the update took; then `update MAC` |
| Needs you, or a check failing | `check MAC --json`, then `log MAC --json` |
| Work waiting, or Running with nothing you placed | `status MAC --json` (each item's reason), `vm list MAC --json` (what each VM is for) |
| A VM that won't go | `vm list MAC --json`, then `vm stop VM MAC` |
| Anything else on the Mac itself | `exec MAC --json -- COMMAND`, such as `exec MAC --json -- ls ~/Library/Logs` |

`exec` is host work: that Mac must offer host work, and with Ask first a person there approves it. It runs as that Mac's taskbox account, sends no code, and is cancelled after `--timeout` (10 min by default, exit 124).

A Mac whose taskbox is too old for a command says which version it runs: `taskbox update MAC` updates it from here, or `taskbox update` at that Mac when it is older than v4.0.0-rc.5. None of these answers holds a key or token.
