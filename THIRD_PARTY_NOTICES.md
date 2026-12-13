# Third-party notices

Workshop's own code is MIT licensed (LICENSE). This repo holds no third-party code.

## Tailscale

The Workshop pkg ships no Tailscale: Workshop uses the Tailscale app.

## Softnet, Tart and Bun

The Workshop pkg ships Softnet, at the version pinned in `versions.json`, re-signed with Workshop's Developer ID and with its own `LICENSE` beside it in `/Library/Application Support/Workshop/network/`. Workshop never bundles Tart: setup downloads it from its own release, pinned by hash in `versions.json`. Tart and Softnet are under the Functional Source License 1.1 with the Apache 2.0 future licence (FSL-1.1-ALv2); read each project's `LICENSE`. That licence lets anyone redistribute the software for any purpose other than a Competing Use (a commercial product or service that substitutes for it or offers substantially the same functionality), with a copy of its terms and its copyright notice. Workshop is free and doesn't substitute for Softnet, and the pkg places Softnet's `LICENSE` beside it. The `workshop` engine is compiled with Bun (MIT), which it carries inside.
