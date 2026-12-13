# Diagnosing a Mac

Run these from any paired Mac, or on the Mac itself without `MAC`. Each answers with `--json`. A paired Mac reads another's log and health (`log`, `about`'s telemetry, `report`) only while that Mac has Share health and logs on in Workshop's Settings (`workshop offer …,diagnostics`); it's off by default, and secrets are cut out of the log as it's written and again before it leaves. Each read or action is a line in that Mac's log (`exec`, `vm stop` and `restart` also show in its menu). Workshop's menu has the same About, Log and Report for each Mac, under its row's ⋯.

Start with these three, in this order, for any Mac:

```
workshop status MAC --json        its word, work, services and what needs you
workshop about MAC --json         which Workshop runs, since when and why, launchd, the app and CLI, Tart, disk, memory, Tailscale, and its own health
workshop log MAC --json           the last 100 lines of Workshop's own log, a JSON line each (--since 1h, --follow)
```

`about`'s `telemetry` is Workshop's own health since it started, in OpenTelemetry's names: its memory and CPU, the menu app's memory while it is open, the work here, how jobs ended and how long they took, and the paired Macs answering. Workshop warns under Needs you when its background process uses over 250 MB or the menu app over 200 MB, or a running job writes nothing and moves no step for an hour.

To watch it over time, `workshop export URL` sends the same figures and Workshop's log, secrets cut out, as OTLP/HTTP JSON to an OpenTelemetry collector every minute (off by default; turning it on asks for Touch ID or the Mac's password; `workshop export off` stops it). `about` says when it last went and what didn't.

Filing a bug: `workshop report MAC` saves about, check, vm list, the log's last lines and every Mac's version in one file on this Mac and prints its path. Keys and tokens are cut out and it is sent nowhere: read it, then attach it.

Then by what the Mac shows:

| It shows | Run, in order |
|---|---|
| Offline or lost contact | `status` here (when it last answered), then at that Mac: `about` (launchd state, Tailscale and its address) |
| An old version after an update | `about MAC --json`: `version` is what runs, `app.version` what's installed, `started.why` whether the update took; then `update MAC` |
| Needs you, or a check failing | `check MAC --json` (asks it now), then `log MAC --since 1h` |
| Stuck, or an update that didn't take | `restart MAC`: once no work runs (it says what it waits for); `--now` ends what runs |
| Work waiting, or Running with nothing you placed | `status MAC --json` (each item's reason), `vm list MAC --json` (what each VM is for) |
| A VM that won't go | `vm list MAC --json`, then `vm stop VM MAC` |
| Anything else on the Mac itself | `exec MAC --json -- COMMAND`, such as `exec MAC --json -- ls ~/Library/Logs` |

`exec` runs as a host job: that Mac must offer host jobs, and with Ask first a person there approves it. It runs as that Mac's Workshop account, sends no code, and is cancelled after `--timeout` (10 min by default, exit 124). Its stdout comes here on stdout; its stderr, and Workshop's words, on stderr.

A Mac whose Workshop is too old for a command says which version it runs: `workshop update MAC` updates it from here. None of these answers holds a key or token.
