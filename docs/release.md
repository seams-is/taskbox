# Releases

## How a release is made

1. Merge the release PR into `main`. `SHELL_VERSION` in `src/shell/service.ts` is the version: the PR sets it (`4.0.0-rc.1` for a candidate, `4.0.0` for the release), and `release.yml` refuses a tag that doesn't match it.
2. Run `bun signer/release.ts VERSION` on the signing Mac. It tags the merge, and the tag starts `.github/workflows/release.yml`. Approve the run in GitHub when the signer asks.
3. The run builds the engine, Taskbox.app and the pkg unsigned (`release/build.sh`) and puts the tarball, the revoke list and an unsigned `statement.json` on a draft release.
4. The signer checks the draft against GitHub (its revoke list drops none of the previous release's: the highest earlier version, pre-releases included; a failed lookup stops it) and builds again here, from the same commit. The engine must match the run's byte for byte. It signs the app and the pkg with the keychain's Developer ID identities and notarizes and staples the pkg (keychain profile `taskbox-notary`). It adds `Taskbox-vVERSION.pkg` to the statement, signs the statement with the release key (Touch ID) and publishes.

`release/selftest-person.sh` checks approvals on a Mac with no Touch ID, in a fresh Tart VM: the app's key is made, Cancel signs nothing, the login password signs, and an agent takes that signature and nothing less.

`release/selftest-upgrade.sh` installs the candidate's pkg over a running older taskbox in fresh Tart VMs (a host job running; a Mac left mid-setup): the job isn't cut and the background process restarts on the new version. With `--self-update DIR|VERSION` (a signed release) the old install also updates itself to it with no pkg: `--old 4.0.0-rc.N --self-update 4.0.0-rc.N+1` needs no build.
Run it before every release on the box, or any Mac that runs VMs and isn't one; `--dry-run` prints its plan. One runs at a time; all it says is also kept in `output.log` in its log folder.

The build leaves the engine and the pkg and nothing else: the app is built in a temp folder and deleted. A release runs only from `/Applications/Taskbox.app`. A copy anywhere else does nothing: the app offers to move it there or open the installed one, and its engine refuses to run. A build signed ad hoc runs anywhere.

The app's updater downloads `statement.json`, `statement.json.sig` and `Taskbox-vVERSION.pkg` from the newest release on its channel (a candidate takes candidates and the final release; a final release only final ones), set up or partway through setup. A release it can't take (unsigned, broken, or a key change still waiting) is skipped for the next newer one, and checks that fail 14 days in a row show "updates are stuck". `taskbox update MAC` has a paired Mac do it now.

## Signing releases (maintainers only)

Only the person publishing taskbox releases signs them, with `bun signer/release.ts VERSION`, a maintainer tool apart from the app and the CLI. People who install and use taskbox never sign anything and need none of its tooling.

The release key lives in the Secure Enclave. Apple's `/usr/bin/ssh-keygen` signs with it through `/usr/lib/ssh-keychain.dylib`. Homebrew OpenSSH is not needed. If it is installed and first on PATH, it breaks Apple's `UseKeychain` option in `~/.ssh/config`; taskbox does not need it, and `brew uninstall openssh` restores Apple's ssh. Hardware security keys such as YubiKeys are not supported for signing.

## The root key

Two keys with separate roles. The release key (Touch ID, above) signs releases and nothing else. The root key, an offline ed25519 key, signs a change of the release key and nothing else; each Mac takes such a change 7 days after it first sees it, so one made in secret can be revoked in time (a newer release whose revoke list names it). The root key never changes by an update. A release key that may be stolen is replaced with the root key, in a release the old key still signs; a lost root key leaves the keys as they are, and releases go on.

Make and pin it once, before rc.6 is signed, in your own Terminal:
1. `/usr/bin/ssh-keygen -t ed25519 -a 100 -C taskbox-root -f ~/taskbox-root` (choose a strong passphrase when asked).
2. In a clone: `bun release/addkey.ts root ~/taskbox-root.pub`, and commit `signers/root_key` in the rc.6 release PR.
3. Save `~/taskbox-root` and its passphrase in your password manager, then `/bin/rm ~/taskbox-root ~/taskbox-root.pub`.

To replace the release key (rare): make the new Secure Enclave key, run `bun release/addkey.ts release VERSION NEW.pub`, put the root key file back from the password manager as `~/taskbox-root`, run `/usr/bin/ssh-keygen -Y sign -n taskbox-root -f ~/taskbox-root signers/transition.json`, then `/bin/rm ~/taskbox-root`. Commit `signers/allowed_signers`, `signers/transition.json` and its `.sig` in that release's PR.
