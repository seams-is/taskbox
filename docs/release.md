# Releases

## How a release is made

1. Merge the release PR into `main`. `SHELL_VERSION` in `src/shell/service.ts` is the version (`4.0.0-rc.7` for a candidate, `4.0.0` for a release); the run refuses a tag that doesn't match it.
2. Push the tag `vVERSION` on that merge. `.github/workflows/release.yml` builds the engine and Taskbox.app, signs them with Developer ID, notarizes and staples the app and the pkg, and leaves a draft release with the zip, the pkg and an unsigned `appcast.xml`.
3. In Terminal, from an up-to-date clone: `bun release/publish.ts VERSION`. It checks the draft's app and pkg (`codesign`, `spctl`, `stapler`), lists the changes since the last release, and once you type the version signs the zip and the feed with the Sparkle key in your login Keychain (allow the prompt) and publishes the draft. `pages.yml` then puts `appcast.xml` on GitHub Pages.

Every Mac's Taskbox.app reads that appcast with [Sparkle](https://sparkle-project.org) every hour, installs a newer release by itself and relaunches; the background process restarts on it once no job runs. A candidate takes candidates and releases; a release, releases only. `taskbox update [MAC]` checks now. A Mac takes only a feed signed by the Sparkle key it pins, never an unsigned one, so updates ship only from your Mac. Lose the key and Macs must reinstall from the pkg.

The pkg is for a first install only: its one admin approval links `/usr/local/bin/taskbox` into the app, installs Softnet and records the Mac's account. It gives the app to that account where Sparkle can update it with no prompt: `/Applications` for an admin, `~/Applications` for a standard account (or one that keeps Taskbox there already). A Mac on rc.5 needs one admin approval to reach rc.6 (the pkg moves Softnet to a protected folder); after that updates install with no prompt.

`release/selftest.sh` and `release/selftest-person.sh` check a fresh install, the candidate's pkg over the last release, and approvals in fresh Tart VMs; run them on a candidate before publishing it.

`release/selftest-net.sh MAC` runs a probe as a Linux and a macOS job on MAC and checks what its VMs can reach: the internet over IPv4, and not MAC, its LAN, the tailnet, link-local or any IPv6. DNS must answer from a public resolver, never from MAC's. Run it on that Mac after each update.

## Setting up the release run (once)

1. In Xcode, Settings, Accounts, Manage Certificates: a Developer ID Application and a Developer ID Installer certificate. In Keychain Access, select both identities and export them as one `.p12` with a password.
2. In App Store Connect, Users and Access, Integrations, App Store Connect API: a team key with the Developer role. Download its `.p8` and note its Key ID and the Issuer ID.
3. From [Sparkle 2.10.1](https://github.com/sparkle-project/Sparkle/releases/tag/2.10.1): `./bin/generate_keys`. It keeps the key in your login Keychain and prints the public key, which goes in `app/Info.plist` as `SUPublicEDKey`, by PR. Then `./bin/generate_keys -x FILE` and keep that file offline only. The key never goes to GitHub.
4. In Terminal, from a clone: `bash release/setup-github.sh`. It stores the secrets in the `release` environment without showing them and sets the repo: release runs from `v*` tags only, Pages published when a release is, and `main` changed only by PR with CI passing. Then delete the `.p12` and `.p8`, or keep them offline.

## VM images

Jobs, services and GitHub runners run Cirrus Labs' images, pinned by digest in `versions.json` (`images`), so every Mac runs the image the release was tested with. To take a newer one, read the tag's current digest without pulling:

`r=ubuntu; t=$(curl -fsS "https://ghcr.io/token?scope=repository:cirruslabs/$r:pull" | sed -E 's/.*"token":"([^"]+)".*/\1/'); curl -fsSI -H "Authorization: Bearer $t" -H "Accept: application/vnd.oci.image.manifest.v1+json" https://ghcr.io/v2/cirruslabs/$r/manifests/latest | grep -i docker-content-digest`

Put it in `versions.json` in a PR, and run a real job on it before the release.

## v4.0.0-rc.6 only: the bridge from taskbox's own updater

Macs on rc.5 still update with taskbox's own updater, which takes a release only with a statement signed by the release key in `signers/allowed_signers`. While that file is in the tree, the run also puts that statement, unsigned, in the draft. Run `bun release/bridge.ts 4.0.0-rc.6` instead of `publish.ts`: it does the same checks, signs the statement with Touch ID too, and publishes. Then merge the PR that removes `signers/`.

A Mac on rc.5 downloads rc.6 itself and waits for an admin (its notice names the pkg). One reached only remotely: as an admin over ssh, `sudo installer -pkg "$HOME/Library/Application Support/taskbox/app/.pkg-v4.0.0-rc.6/Taskbox-v4.0.0-rc.6.pkg" -target /` (`$HOME` of the account taskbox runs as), then log in to it once with Screen Sharing so Taskbox opens again. The release notes say the same.
