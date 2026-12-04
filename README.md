# taskbox

taskbox turns a spare Apple silicon Mac, the box, into a GitHub Actions runner host. Each job runs in a fresh Tart VM that is deleted afterwards.

Every job on a box is untrusted code. A box never runs a job that holds secrets. Those stay on GitHub's hosted runners.

## Install

You need an Apple silicon Mac for the box and macOS's own tools, `/usr/bin/ssh` and `/usr/bin/ssh-keygen`, which taskbox calls by full path. It never asks you to install, replace or reconfigure anything outside itself: no Homebrew OpenSSH, no PATH changes, no edits to `~/.ssh/config`. Installing never involves signing; only the maintainer signs releases ([docs/release.md](docs/release.md)).

1. Make a private settings repo in your organisation. Copy `taskbox.example.json` to `taskbox.json` there. Set `org`, `jobsFrom` (the one repo whose jobs the box runs), `appId` and `runnerGroup`.
2. Make a runner group, limited to selected private repos, that lists the one repo.
3. Install taskbox for the controller on your own Mac from the [release page](https://github.com/seams-is/taskbox/releases).

## First steps

Turn on Remote Login on the new Mac (System Settings, General, Sharing). Then, from the controller:

`taskbox box install ADMIN@MAC --settings ORG/REPO`

It checks the signed release, copies it and your settings to the Mac, and installs over ssh. It asks for each password in your terminal. It shows the release and the key that signed it, and waits for your `yes`. Then the Mac restarts.

At the Mac's screen, log in as your admin user and type `taskbox confirm`. Answer `yes` to each release key only if `taskbox sign --fingerprint` on the signing Mac shows the same. Back at the controller, press Return. That runs `taskbox box add` and `taskbox connect github`.

Install at the Mac's screen instead? Unpack the release tarball and type `sh taskbox/install.sh --settings ORG/REPO`.

## Help

Type `taskbox help` for every command. Add `--help` to a command for its flags. `taskbox status` shows the box now. `taskbox check` lists each check with its fix.

## The Mac app

`app/` holds Taskbox.app, the menu-bar app over the engine. `app/build.sh` builds it (with `IDENTITY` set, signed with Developer ID). `bun app/dev.ts` runs two background processes on temp folders to try it against.

## Licences

MIT ([LICENSE](LICENSE)). Tart, Softnet and Tailscale have their own licences ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). taskbox never bundles Tart.

## Contributing

A comment in `src/` says why, never what. Keep only a security invariant, a non-obvious reason, an upstream or OS behaviour, or a format the code parses. No history: no version numbers, "was", "used to", "renamed", "earlier". No narration, step numbers or restated names. A file header is at most 3 lines, and a comment over 3 lines needs a reason to be that long.
