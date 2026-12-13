#!/bin/bash
# The release tarball: the commit's tree under one top folder, workshop/. The release run and the
# round-trip test both build it here, so what is tested is what ships.
set -euo pipefail
[ $# -eq 2 ] || { echo "usage: release/tarball.sh COMMIT OUT.tar.gz" >&2; exit 2; }
git archive --format=tar --prefix=workshop/ "$1" | gzip -n -9 > "$2"
