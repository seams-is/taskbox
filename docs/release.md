# Releases

## How a release is made

Run every release script from a clone of seams-is/taskbox on an up-to-date `main` with nothing changed; the scripts check, and say what to run if not.

1. Merge the release PR into `main`. `SHELL_VERSION` in `src/shell/service.ts` is the version (`4.0.0-rc.7` for a candidate, `4.0.0` for a release); the run refuses a tag that doesn't match it.
2. In Terminal: `bun release/tag.ts VERSION`. Once every check on main's head has passed, it tags it `vVERSION` and follows the run: `.github/workflows/release.yml` builds the engine and Taskbox.app, signs them with Developer ID, notarizes and staples the app and the pkg, and leaves a draft release with the zip, the pkg and an unsigned `appcast.xml`.
3. In Terminal, from an up-to-date clone: `bun release/publish.ts VERSION`. It checks the draft's app and pkg (`codesign`, `spctl`, `stapler`), lists the changes since the last release, and once you press Enter signs the zip and the feed with the Sparkle key in your login Keychain (allow the prompt) publishes the draft, and puts the signed `appcast.xml` up on the release channel: `bun feed.ts publish taskbox` in a temp clone of [seams-is/releases](https://github.com/seams-is/releases) opens a PR there that merges itself once its CI has checked the signature, then deploys it to `https://releases.seams.is/taskbox/appcast.xml` (`SUFeedURL`). Your gh login needs write access to seams-is/releases, and its `namespaces.json` must give `taskbox` the `sparkle` scheme and the key `app/Info.plist` pins; `publish.ts` checks both before it signs anything.

Every Mac's Taskbox.app reads that appcast with [Sparkle](https://sparkle-project.org) every hour, installs a newer release by itself and relaunches; the background process restarts on it once no job runs. With Install updates automatically off in Taskbox's settings (Sparkle's own setting), it shows the new release for the person to install instead. Check for Updates… in Taskbox's menu checks now. A candidate takes candidates and releases; a release, releases only. `taskbox update [MAC]` checks now: run it first to take a release before the hourly check, and before any `installer` command, which needs the pkg downloaded. A Mac takes only a feed signed by the Sparkle key it pins, never an unsigned one, so updates ship only from your Mac. Lose the key and Macs must reinstall from the pkg.

The pkg is for a first install only: its one admin approval links `/usr/local/bin/taskbox` into the app, installs Softnet and records the Mac's account. It gives the app to that account where Sparkle can update it with no prompt: `/Applications` for an admin, `~/Applications` for a standard account (or one that keeps Taskbox there already). A Mac on rc.5 needs one admin approval to reach rc.6 (the pkg moves Softnet to a protected folder); after that updates install with no prompt.

`release/selftest.sh` and `release/selftest-person.sh` check a fresh install, the candidate's pkg over the last release, and approvals in fresh Tart VMs; run them on a candidate's draft before publishing it (`selftest.sh` takes the draft's pkg and the last release's from GitHub).

`release/selftest-net.sh MAC` runs a probe as a Linux and a macOS job on MAC and checks what its VMs can reach: the internet over IPv4, and not MAC, its LAN, the tailnet, link-local or any IPv6. DNS must answer from a public resolver, never from MAC's. Run it on that Mac after each update.

## Setting up a Mac to release (once per Mac)

In Terminal, from a clone: `bun release/setup.ts` (`--check` only checks; [secrets.md](secrets.md) lists every key and secret). It checks gh, Apple's command line tools and bun at its pin; finds, restores or makes the Sparkle key in your login Keychain (with Sparkle at its pin) and backs it up to a file you keep offline; checks `app/Info.plist` pins that key (and opens the PR if not); checks your Developer ID Application and Installer identities and their expiry; then runs `release/setup-github.sh` to store the release secrets (kept when all are set; `--secrets` asks again). Run it again any time. Each step says what to do if it stops.

To abandon a release before it's published, at any point: `bun release/cancel.ts VERSION` (`--dry-run` first) stops its run, deletes its draft and tag and closes any feed PR, so VERSION can be tagged again. Stopped with Ctrl-C, `tag.ts`, `publish.ts` and `cancel.ts` each finish the job when run again.

## Rolling back

`bun release/rollback.ts VERSION` (`--dry-run` first). A draft is deleted with its tag. A published release goes back to a draft, the release channel (by a PR to seams-is/releases) serves the previous release's signed feed again, and a PR reverts what VERSION brought, as the next version: Sparkle never installs an older version, so Macs that took VERSION move on only when that is released.

## VM images

Jobs, services and GitHub runners run Cirrus Labs' images, pinned by digest in `versions.json` (`images`). `bun scripts/pin-images.ts` pins each to its tag's digest today, without pulling; put the change in a PR, and run a real job on it before the release.

## v4.0.0-rc.6 only: the bridge from taskbox's own updater

Macs on rc.5 still update with taskbox's own updater, which takes a release only with a statement signed by the release key in `signers/allowed_signers`. While that file is in the tree, the run also puts that statement, unsigned, in the draft. Run `bun release/bridge.ts 4.0.0-rc.6` instead of `publish.ts`: it does the same checks, signs the statement with Touch ID too, and publishes. Then merge the PR that removes `signers/`.

A Mac on rc.5 downloads rc.6 itself and waits for an admin (its notice names the pkg). One reached only remotely: run `taskbox update` on it first (it checks only hourly, and the pkg isn't there until it has downloaded), then as an admin over ssh, `sudo installer -pkg ~ACCOUNT/"Library/Application Support/taskbox/app/.pkg-v4.0.0-rc.6/Taskbox-v4.0.0-rc.6.pkg" -target /` (`ACCOUNT`: the account taskbox runs as), then log in to it once with Screen Sharing so Taskbox opens again. The release notes say the same.
