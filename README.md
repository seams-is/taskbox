# Workshop

Workshop shares your Apple silicon Macs' compute. Every Mac on your tailnet that runs Workshop is a peer: it runs work for the others and can manage them. Work runs in fresh Tart VMs (macOS or Linux, deleted afterwards) or on a whole Mac, for GPU- or memory-heavy apps that a VM can't run.

## Install

Download `Workshop-vX.Y.Z.pkg` from the [releases](https://github.com/seams-is/workshop/releases) and open it. Installer asks for an admin approval once. It puts Workshop.app in `/Applications` (`~/Applications` for a standard account), links the `workshop` command and adds Softnet, the VMs' network filter (the one part that runs as root). If taskbox v3 was on the Mac, the installer removes it and Workshop shows what it removed.

Workshop opens in the menu bar and asks, in order: what this Mac shares, which account runs the work, and (with host jobs) which separate account whole-Mac work uses. It then ticks off the Mac's settings, Tailscale (it opens Tailscale's installer if the Mac lacks it) and pairing. Updates install themselves, with no prompt and nothing typed in a terminal.

**From taskbox (Workshop's old name):** the update installs Workshop with one admin approval and removes taskbox. Then pair your Macs again, connect GitHub again on the Mac that takes GitHub jobs, and run `workshop tidy` on each Mac to delete taskbox's old keys. Jobs' `::taskbox-step::` markers and `TASKBOX_*` variables still work for this one release: move them to `::workshop-step::` and `WORKSHOP_*`.

**Upgrading from rc.5:** each Mac needs one admin approval (the pkg moves Softnet to a protected folder); after that updates install with no prompt. Choose **Hand over key** under Needs you once, so paired Macs keep trusting this Mac.

- **One account per Mac:** Workshop runs as the account that installed it, while it's logged in. It never switches accounts, and adds none itself: for whole-Mac work, setup opens System Settings so you can add one.
- **No macOS settings changed:** sleep, the firewall, updates and sharing stay as you set them. Workshop shows each one that matters as a check, with a button that opens its Settings pane.
- **FileVault on or off:** either works. A FileVault Mac that restarts waits at its unlock screen; the other Macs say so.
- **Reboots:** while a Mac restarts, or waits for someone to log in after it, the other Macs show it as offline or waiting for login. Work that was running fails as interrupted; nothing runs twice by itself.

## Add a Mac

Install the pkg on the other Mac too, then choose **Add a Mac…** in the menu on either Mac and pick the other from the tailnet's Macs. Or from the CLI (no name: pick from the list):

```
workshop pair mac-b
```

Workshop pops up on both Macs with the same code. If the codes match, choose **Approve** on each, with Touch ID or the Mac's password; if not, **Deny**.

## Run a job

From inside a git repo:

```
workshop run --kind linux -- make test
workshop run --kind macos --on mac-b --out results -- xcodebuild test
```

`run` sends the repo at HEAD (or `--source DIR`), shows the log, and exits with the job's own exit status. What the job leaves in `out/` comes back into `--out`'s folder, never over a file already there (`--force` overwrites). `workshop job list` lists open jobs and the last day's (`--all` for older ones), `workshop status` shows what each Mac is doing, and `workshop check` says what needs fixing.

A job shows how far it has got by printing `::workshop-step::NAME` as each step starts, `::workshop-step-end::failed` (or `skipped`) when one doesn't pass, and `::workshop-progress::40 TEXT` for a percentage. GitHub's `::group::NAME` lines count as steps too, and a GitHub job shows its workflow's own steps. Every Mac's `workshop job list` and menu show the current step; `workshop job show ID` shows the checklist, Workshop's own setup steps first. The result is still the exit status.

## Whole-Mac work

```
workshop run --whole-mac --on mac-b
```

Pairing is the consent: it starts without anyone approving it, and that Mac's person is told who is using it and how to end it. The Mac is then yours, in its whole-Mac account, over Screen Sharing or ssh at the address `run` prints; new jobs wait until `workshop job end ID MAC`. That account is a separate one, never the Mac person's own: setup lists the Mac's accounts to choose from, or opens System Settings to add one (`workshop setup --whole-mac-account ACCOUNT` later). Workshop runs nothing in it. A Mac that should ask first offers `ask` (`workshop offer vm,host,ask`, or **Ask first** in its menu): a person there then approves each host job or whole-Mac request from another Mac.

## Secrets

Jobs may carry secrets unless told not to. A Mac that runs untrusted code, such as pull requests, should be set to No secrets:

```
workshop offer vm,host,no-secrets
workshop run --kind linux --no-secrets -- make test
```

The first sets it for the Mac you type it on, the second for one job.

A Mac offers nothing until you choose. Turning something on, turning No secrets, Ask first or Private off, or letting more host jobs run at once (`workshop offer --host-jobs 2`; 1 by default, each in its own folder) asks for Touch ID or the Mac's password in Workshop, from the menu or the CLI. Turning things off asks nothing, and no other Mac can change them.

## Private jobs

```
workshop run --kind linux --private -- make test
workshop offer vm,host,private
```

A private job gets a random id, and only the Mac that sent it sees its steps, log and outputs; they're deleted once they have arrived, or 24 h after it ends. Every Mac still sees that it runs, its size and who sent it. It isn't a sandbox: that Mac's own person could still look at its files while it runs. `private` in a Mac's offers makes every job it takes private, its GitHub jobs included, and refuses one sent with `--id`.

## GitHub jobs

Turn on GitHub jobs, then choose **Connect GitHub** under it in Workshop's menu (or run `workshop connect github`). Give the GitHub org; your browser makes and installs the App. Its VMs then take jobs as one-job runners labelled `self-hosted, workshop` (or `workshop-no-secrets` on a Mac that takes none).

## Serve

```
workshop serve ./site 8080 --for 2h
```

That gives a public URL for a server in its own Linux VM, closed after `--for`. Dotfiles (`.git`, `.env`) stay behind, and your home folder or the whole disk is never served. The menu shows each service's URL and time left, with Extend and Close.

`workshop help` lists every command. To find out what a Mac is doing, from any paired Mac: [docs/diagnose.md](docs/diagnose.md).

## Quit

**Quit** in the menu, or `workshop quit`, stops Workshop on this Mac until you open Workshop again (or `workshop start`) or log in again. With work running it says what ends and asks first; paired Macs show the Mac as Stopped.

## Remove

**Remove…** in the menu takes Workshop away with one admin approval and lists what it removed. Choose **Remove workshop, keep my data** to leave Workshop's VMs and images in `~/.tart`, or **Remove everything** to delete them too. VMs and images that aren't Workshop's always stay.

## Build

[docs/develop.md](docs/develop.md) gives the command for each workflow: set up and check, try a build, pins, release, roll back and clean up. [docs/release.md](docs/release.md) says how a release is built, signed and published; [docs/secrets.md](docs/secrets.md) lists every key and secret. [docs/engine.md](docs/engine.md) describes the state machine both run. Tests that put a window on screen run only on CI or with `WORKSHOP_UI_TESTS=1`.

## Licences

MIT ([LICENSE](LICENSE)). Softnet, Tart and Bun have their own ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). Workshop never bundles Tart.

## Contributing

While working, `scripts/check.sh --affected` runs the typecheck, the copy and spec checks, and only the tests the change reaches since `origin/main`; add `--on MAC` to run them in a macOS VM on a paired Mac. CI runs the whole suite. `bun run copy` and `bun run spec` write the generated words and `docs/state-machine.md`; `app/Sources/Copy.swift` is made at build and test time, never committed.

A comment in `src/` says why, never what: a security invariant, a non-obvious reason, an upstream or OS behaviour, or a format the code parses. No history in comments. A file header is at most 3 lines.
