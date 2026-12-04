# Third-party notices

taskbox's own code is MIT licensed (LICENSE). This repo holds no third-party code.

## Tailscale

The taskbox pkg ships no Tailscale: taskbox uses the Tailscale app. `.github/workflows/build-tailscale.yml` builds `tailscale` and `tailscaled` from Tailscale's open source code for taskbox v3 boxes, published as `tailscale.tar.gz` on this repo's v3 releases with Tailscale's licence as `LICENSE-tailscale` and Go's as `LICENSE-go`. The binaries also hold Go modules, each under its own licence (`go version -m tailscaled` lists them).

```
BSD 3-Clause License

Copyright (c) 2020 Tailscale Inc & contributors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Softnet, Tart and Bun

The taskbox pkg ships Softnet, at the version pinned in `versions.json`, re-signed with taskbox's Developer ID and with its own `LICENSE` beside it in `/Library/Application Support/Taskbox/softnet/`. taskbox never bundles Tart: setup downloads it from its own release, pinned by hash in `versions.json`. Tart and Softnet are under the Functional Source License 1.1 with the Apache 2.0 future licence; read each project's `LICENSE`. The `taskbox` engine is compiled with Bun (MIT), which it carries inside.
