# taskbox

taskbox shares your Apple silicon Macs' compute. Each Mac on your tailnet runs work for the others: macOS or Linux jobs in fresh Tart VMs, deleted afterwards, and short-lived public URLs for a server. Every Mac is a peer: it runs work and manages the others. Jobs are untrusted code and never hold secrets.

## Install

You need macOS on Apple silicon and the [Tailscale app](https://tailscale.com/download/mac), signed in.

Download `Taskbox-vX.Y.Z.pkg` from the [releases](https://github.com/seams-is/taskbox/releases) and open it. Installer asks for an admin password once. It places Taskbox.app, the `taskbox` command, and Softnet (the VMs' network filter, the one part that runs as root). If taskbox v3 was on the Mac, the installer removes it and Taskbox shows what it removed.

Taskbox opens in the menu bar and walks you through setup. Updates install themselves from the app. taskbox never runs `sudo`.

## Add a Mac

Install the pkg on the other Mac too, then choose **Add a Mac…** in the menu, or type `taskbox add HOST` (its tailnet name). Both Macs show a code: confirm it matches.

## Run a job

```
taskbox run --kind linux --memory 4 -- make test
taskbox run --kind macos --memory 8 --on MAC -- xcodebuild test
```

`taskbox status` shows what each Mac is doing. `taskbox job list` lists the jobs.

## Serve

```
taskbox serve ./site 8080 --for 2h
```

That gives a public URL for a server in its own Linux VM, closed after `--for`. The menu shows each service's URL and time left, with Extend and Close.

`taskbox help` lists every command.

## Build

`release/build.sh OUT` builds Taskbox.app and the installer pkg; [docs/release.md](docs/release.md) says how a release is signed and published. [docs/engine.md](docs/engine.md) describes the state machine both run. `bun test` runs the tests.

## Licences

MIT ([LICENSE](LICENSE)). Softnet, Tart and Bun have their own ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). taskbox never bundles Tart.

## Contributing

A comment in `src/` says why, never what: a security invariant, a non-obvious reason, an upstream or OS behaviour, or a format the code parses. No history in comments. A file header is at most 3 lines.
