#!/bin/bash
# go/build.sh OUT: taskbox in Go, universal (arm64 and x86_64, joined by lipo) and unsigned, at OUT/taskbox.
# Reproducible: the same source with the same Go (versions.json, SHA-256 checked) and the same Xcode gives the same
# bytes, wherever the tree is and whatever is in the caches. cgo is in for the Security framework, so the C side is
# held still too: the clang of the selected Xcode, the macOS SDK and deployment target, no debug info, and Go's own
# path trimming. The toolchain is printed with the hash, so two builds can be compared.
set -euo pipefail
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
. "$(dirname "$0")/../scripts/lib.sh"
OUT=${1:-}
[ -n "$OUT" ] || { echo "usage: go/build.sh OUT"; exit 2; }
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(dirname "$HERE")
mkdir -p "$OUT"
OUT=$(CDPATH= cd -- "$OUT" && pwd -P)

step "Go at its pin in versions.json"
GO="$("$REPO/scripts/fetch.sh" go)/go/bin/go"
# Only the pinned Go, no module downloads (taskbox's Go has no dependencies), no VCS stamp.
export GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly GOWORK=off GOENV=off GOOS=darwin CGO_ENABLED=1
export MACOSX_DEPLOYMENT_TARGET=26.0 # app/Info.plist LSMinimumSystemVersion
CC=$(xcrun --find clang)
SDK=$(xcrun --sdk macosx --show-sdk-path)
export CC SDKROOT=$SDK
export CGO_CFLAGS="-O2 -isysroot $SDK -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" CGO_LDFLAGS="-isysroot $SDK -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"

# The version it says is SHELL_VERSION, read as app/build.sh and release.yml read it.
version=$(sed -n 's/^export const SHELL_VERSION = "\(.*\)";$/\1/p' "$REPO/src/shell/service.ts")
[ -n "$version" ] || fail "no SHELL_VERSION in src/shell/service.ts. Report it."

step "building arm64 and x86_64"
for arch in arm64 amd64; do
  rm -f "$OUT/taskbox-$arch"
  GOARCH=$arch "$GO" build -C "$HERE" -trimpath -buildvcs=false -ldflags="-s -w -X main.version=$version" -o "$OUT/taskbox-$arch" ./cmd/taskbox
done
step "joining them with lipo"
rm -f "$OUT/taskbox"
lipo -create -output "$OUT/taskbox" "$OUT/taskbox-arm64" "$OUT/taskbox-amd64"
rm -f "$OUT/taskbox-arm64" "$OUT/taskbox-amd64"
[ "$(lipo -archs "$OUT/taskbox")" = "x86_64 arm64" ] || fail "lipo made $(lipo -archs "$OUT/taskbox"), not x86_64 and arm64. Report it."

echo "toolchain $("$GO" version | cut -d' ' -f3) | $("$CC" --version | head -1) | SDK $(xcrun --sdk macosx --show-sdk-version) | $(xcode-select -p)"
echo "taskbox $(shasum -a 256 "$OUT/taskbox" | cut -c1-64) $(stat -f %z "$OUT/taskbox") bytes"
