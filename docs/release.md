# Releases

## How a release is made

1. Merge the release PR into `main`. `SHELL_VERSION` in `src/shell/service.ts` is the version: the PR sets it (`4.0.0-rc.1` for a candidate, `4.0.0` for the release), and `release.yml` refuses a tag that doesn't match it.
2. Run `bun signer/release.ts VERSION` in the Terminal app on the signing Mac, from a clone at the release commit. It first shows what the release holds: the commit, the PRs since the previous release, and the files to read closely (the signer, the build, the release keys, workflows, install scripts, the updater, pinned tools). Type the version to go on; anything else stops with nothing tagged, built or signed. It then tags the merge, and the tag starts `.github/workflows/release.yml`. Approve the run in GitHub when the signer asks.
3. The run builds the engine, Taskbox.app and the pkg unsigned (`release/build.sh`) and puts the tarball, the revoke list and an unsigned `statement.json` on a draft release.
4. The signer checks the draft against GitHub (its revoke list drops none of the previous release's: the highest earlier version, pre-releases included; a failed lookup stops it) and builds again here, from the same commit. The engine must match the run's byte for byte. It signs the app and the pkg with the keychain's Developer ID identities and notarizes and staples the pkg (keychain profile `taskbox-notary`). It adds `Taskbox-vVERSION.pkg` to the statement, signs the statement with the release key (Touch ID) and publishes.

`release/selftest-person.sh` checks approvals on a Mac with no Touch ID, in a fresh Tart VM: the app's key is made, Cancel signs nothing, the login password signs, and an agent takes that signature and nothing less.

`release/selftest-upgrade.sh` installs the candidate's pkg over a running older taskbox in fresh Tart VMs (a host job running; a Mac left mid-setup): the job isn't cut and the background process restarts on the new version. With `--self-update DIR|VERSION` (a signed release) the old install also updates itself to it with no pkg: `--old 4.0.0-rc.N --self-update 4.0.0-rc.N+1` needs no build.
Run it before every release on the box, or any Mac that runs VMs and isn't one; `--dry-run` prints its plan. One runs at a time; all it says is also kept in `output.log` in its log folder.

The build leaves the engine and the pkg and nothing else: the app is built in a temp folder and deleted. A release runs only from `/Applications/Taskbox.app`. A copy anywhere else does nothing: the app offers to move it there or open the installed one, and its engine refuses to run. A build signed ad hoc runs anywhere.

The app's updater downloads `statement.json`, `statement.json.sig` and `Taskbox-vVERSION.pkg` from the newest release on its channel (a candidate takes candidates and the final release; a final release only final ones), set up or partway through setup. A release it can't take (unsigned, broken, or a key change still waiting) is skipped for the next newer one, and checks that fail 14 days in a row show "updates are stuck". `taskbox update MAC` has a paired Mac do it now.

## VM images

Jobs, services and GitHub runners run Cirrus Labs' images, pinned by digest in `versions.json` (`images`), so every Mac runs the image the release was tested with. To take a newer one, read the tag's current digest without pulling:

`r=ubuntu; t=$(curl -fsS "https://ghcr.io/token?scope=repository:cirruslabs/$r:pull" | sed -E 's/.*"token":"([^"]+)".*/\1/'); curl -fsSI -H "Authorization: Bearer $t" -H "Accept: application/vnd.oci.image.manifest.v1+json" https://ghcr.io/v2/cirruslabs/$r/manifests/latest | grep -i docker-content-digest`

Put it in `versions.json` in a PR, and run a real job on it before the release.

## Signing releases (maintainers only)

Only the person publishing taskbox releases signs them, with `bun signer/release.ts VERSION`, a maintainer tool apart from the app and the CLI. People who install and use taskbox never sign anything and need none of its tooling.

The release key lives in the Secure Enclave. Apple's `/usr/bin/ssh-keygen` signs with it through `/usr/lib/ssh-keychain.dylib`. Homebrew OpenSSH is not needed. If it is installed and first on PATH, it breaks Apple's `UseKeychain` option in `~/.ssh/config`; taskbox does not need it, and `brew uninstall openssh` restores Apple's ssh. Hardware security keys such as YubiKeys are not supported for signing.

## The second release key (once, before rc.6 is signed)

A Mac pins two release keys: the Secure Enclave key above, and a second one kept offline. A release signed by either is taken. A change of the keys must be signed by both, and each Mac takes it 7 days after it first sees it, so it can be revoked (by publishing a newer release whose revoke list names it) in time. If one key is lost, the other still signs releases, but the keys can't change any more.

1. On a second Mac you keep offline (none to hand: this Mac, as a second key), in Terminal:
   `mkdir -m 700 -p ~/.ssh/taskbox-release-offline && SSH_SK_PROVIDER=/usr/lib/ssh-keychain.dylib /usr/bin/ssh-keygen -t ecdsa-sk -O resident -N "" -C taskbox-release-offline -f ~/.ssh/taskbox-release-offline/key`
2. Copy `~/.ssh/taskbox-release-offline/key.pub` (public, safe to copy) to the signing Mac. In a clone there: `bun release/addkey.ts 4.0.0-rc.6 PATH/key.pub`. It pins the key and writes `signers/transition.json`.
3. Sign that with the current key (Touch ID), as it prints: `SSH_SK_PROVIDER=/usr/lib/ssh-keychain.dylib /usr/bin/ssh-keygen -Y sign -n taskbox-release -f ~/.ssh/taskbox-release/id_ecdsa_sk_rk_taskbox-release signers/transition.json`
4. Commit `signers/allowed_signers`, `signers/transition.json` and `signers/transition.json.sig` in the rc.6 release PR.

A later change of the keys is signed with both keys, the two `.sig` files joined into `signers/transition.json.sig`.
