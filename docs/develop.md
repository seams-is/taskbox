# Developing and releasing workshop

Each workflow is one command; each says every step as it runs, what to do when one fails, and cleans up after itself. Owner-only commands run in the owner's own Terminal app, from an up-to-date clone.

## Every day

- **Set up and check:** `scripts/check.sh` brings bun at its pin, installs, and runs the typecheck, the generated-copy and spec checks and the tests. `--affected` runs only the tests the change reaches; `--on MAC` runs it in a fresh macOS VM on a paired Mac. CI runs the whole suite.
- **Try something:** `app/build.sh` builds Workshop Dev in `app/build.noindex`, an app of its own that never touches the installed one. `workshop run --kind macos --no-secrets -- CMD` runs anything in a VM that is deleted afterwards.
- **Clean up:** `scripts/clean.sh` lists what the scripts left (old downloads, builds, temp folders, stopped self-test VMs, merged branches); `--yes` removes it.

## Pins

Every download (bun, Tart, Softnet, Sparkle, the runner, cloudflared, gitleaks) and every VM image is pinned in `versions.json`, by SHA-256 or digest, and nowhere else (`test/sources.test.ts`). `scripts/fetch.sh NAME` is the one way a pinned download comes in. To move a pin, change `versions.json` in a PR; `bun scripts/pin-images.ts` pins each image to its tag's digest today. The version is `SHELL_VERSION` in `src/shell/service.ts`. The repo is named once, by `REPO` in `release/appcast.ts` (and `setup-github.sh`, checked to match); the feed's URL, by `SUFeedURL` in `app/Info.plist`.

## Releasing (owner)

1. Once per Mac: `bun release/setup.ts`. `bun release/setup.ts --check` checks every key, secret and setting ([secrets.md](secrets.md)), and changes nothing.
2. Merge a PR that sets `SHELL_VERSION`, then `bun release/tag.ts VERSION`: it tags main once its checks pass and follows the release run, which leaves a signed, notarized draft.
3. `bun release/publish.ts VERSION` checks the draft, signs it with the Sparkle key and publishes it ([release.md](release.md)).

## Rolling back (owner)

`bun release/rollback.ts VERSION [--dry-run]`. A draft is deleted with its tag. A published release goes back to a draft, the feed of the release before it is served again (already signed), and a PR reverts what VERSION brought as the next version: Sparkle never installs an older version, so Macs that took VERSION move on only when that one is released (`tag.ts`, then `publish.ts`).

## Workflow files

Changes to `.github/workflows/` go to the owner as a patch, since agents' tokens can't push them: `git apply` it on the PR's branch, then push.
