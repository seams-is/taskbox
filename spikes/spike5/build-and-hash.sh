#!/usr/bin/env bash
# Spike 5: build the engine the way ci.yml's `compiled` job does and print its hashes.
# Usage: build-and-hash.sh OUTDIR   (run from the repo root, bun on PATH)
set -euo pipefail
out=${1:?outdir}
mkdir -p "$out"
bun --version; shasum -a 256 "$(command -v bun)"
bun build --compile src/cli.ts --outfile "$out/taskbox"
shasum -a 256 "$out/taskbox"
# The compiled file is bun's own binary plus an appended payload; hash the parts separately.
size=$(stat -f %z "$out/taskbox" 2>/dev/null || stat -c %s "$out/taskbox")
echo "size $size"
