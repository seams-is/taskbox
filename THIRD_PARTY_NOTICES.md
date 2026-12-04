# Third-party notices

taskbox's own code is MIT licensed (LICENSE). This repo holds no third-party code.

## Tailscale

The taskbox pkg ships no Tailscale: taskbox uses the Tailscale app.

## Softnet, Tart and Bun

The taskbox pkg ships Softnet, at the version pinned in `versions.json`, re-signed with taskbox's Developer ID and with its own `LICENSE` beside it in `/Library/Application Support/Taskbox/softnet/`. taskbox never bundles Tart: setup downloads it from its own release, pinned by hash in `versions.json`. Tart and Softnet are under the Functional Source License 1.1 with the Apache 2.0 future licence (FSL-1.1-ALv2); read each project's `LICENSE`. That licence lets anyone redistribute the software for any purpose other than a Competing Use (a commercial product or service that substitutes for it or offers substantially the same functionality), with a copy of its terms and its copyright notice. taskbox is free and doesn't substitute for Softnet, and the pkg places Softnet's `LICENSE` beside it. The `taskbox` engine is compiled with Bun (MIT), which it carries inside.
