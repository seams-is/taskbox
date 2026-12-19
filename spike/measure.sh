#!/bin/bash
# Spike (not for merge): Bun vs Go on the same slice, on a GitHub-hosted macOS runner (spike-go.yml). Never on a
# person's Mac. Prints every number to results.txt in RUNNER_TEMP and the job summary.
set -euo pipefail
cd "$(dirname "$0")/.."
T=${RUNNER_TEMP:?}
OUT=$T/results.txt
B=$T/bin
mkdir -p "$B"
: > "$OUT"
say() { echo "$*" | tee -a "$OUT"; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
secs() { local s e; s=$(now); "$@" > /dev/null; e=$(now); perl -e 'printf "%.2f", $ARGV[1] - $ARGV[0]' "$s" "$e"; }
size() { perl -e 'printf "%.1f MB", (-s $ARGV[0]) / 1e6' "$1"; }

say "runner: $(sysctl -n machdep.cpu.brand_string), $(sysctl -n hw.ncpu) cores, $(($(sysctl -n hw.memsize) / 1073741824)) GB, macOS $(sw_vers -productVersion)"
say "bun $(bun --version); $(go version)"

say "## build (wall s)"
say "bun: real CLI+engine (src/shell/bin.ts) --compile: $(secs bun build --compile src/shell/bin.ts --outfile "$B/tb-bun") s"
say "bun: slice agent (spike/bun/agent.ts) --compile: $(secs bun build --compile spike/bun/agent.ts --outfile "$B/agent-bun") s"
say "bun: real CLI again (warm): $(secs bun build --compile src/shell/bin.ts --outfile "$B/tb-bun.2") s"
say "bun: real CLI for x64 (--target=bun-darwin-x64, fetches that runtime): $(secs bun build --compile --target=bun-darwin-x64 src/shell/bin.ts --outfile "$B/tb-bun-x64") s"
(
  cd spike/go
  export GOCACHE=$T/gocache CGO_ENABLED=0 GOFLAGS=-trimpath
  say "go: arm64, empty build cache: $(secs env GOARCH=arm64 go build -ldflags='-s -w' -o "$B/tb-go-arm64" .) s"
  say "go: amd64, warm std cache: $(secs env GOARCH=amd64 go build -ldflags='-s -w' -o "$B/tb-go-amd64" .) s"
  echo "// touched" >> engine.go
  say "go: arm64 after a one-file edit: $(secs env GOARCH=arm64 go build -ldflags='-s -w' -o "$B/tb-go-arm64.edit" .) s"
  git checkout -- engine.go
  go build -ldflags='-s -w' -o "$B/drive" ./drive
  go build -o "$B/tb-go-unstripped" .
  GOCACHE=$T/gocache2 GOARCH=arm64 go build -ldflags='-s -w' -o "$B/tb-go-arm64.2" .
  say "go: gofmt -l: $(gofmt -l . | tr '\n' ' ')"; gofmt -d . | head -80
  say "go: vet: $(go vet ./... 2>&1 | tr '\n' ' ' || true)"
  say "go: modules (go list -m all): $(go list -m all | wc -l | tr -d ' ') ($(go list -m all | tr '\n' ' '))"
  say "go: non-std packages linked: $(go list -deps -f '{{if not .Standard}}{{.ImportPath}}{{end}}' . | tr '\n' ' ')"
  say "go: std packages linked: $(go list -deps -f '{{if .Standard}}x{{end}}' . | grep -c x)"
)
lipo -create -output "$B/tb-go" "$B/tb-go-arm64" "$B/tb-go-amd64"
lipo -create -output "$B/tb-bun-universal" "$B/tb-bun" "$B/tb-bun-x64"
say "go version -m: $(go version -m "$B/tb-go-arm64" | grep -E 'CGO_ENABLED|-trimpath|GOARCH' | tr -s '\t\n' '  ')"

say "## size"
say "bun real CLI+engine arm64: $(size "$B/tb-bun"); x64: $(size "$B/tb-bun-x64"); universal (lipo): $(size "$B/tb-bun-universal")"
say "bun slice agent arm64: $(size "$B/agent-bun")"
say "go slice arm64 stripped: $(size "$B/tb-go-arm64"); amd64: $(size "$B/tb-go-amd64"); universal: $(size "$B/tb-go"); arm64 unstripped: $(size "$B/tb-go-unstripped")"
say "dynamic libraries, bun: $(otool -L "$B/tb-bun" | tail -n +2 | awk '{print $1}' | tr '\n' ' ')"
say "dynamic libraries, go: $(otool -arch arm64 -L "$B/tb-go" | tail -n +2 | awk '{print $1}' | tr '\n' ' ')"

say "## reproducible (same source built twice)"
cmp -s "$B/tb-bun" "$B/tb-bun.2" && say "bun: identical" || say "bun: differ ($(cmp "$B/tb-bun" "$B/tb-bun.2" 2>&1 | head -1); $(cmp -l "$B/tb-bun" "$B/tb-bun.2" | wc -l | tr -d ' ') bytes)"
cmp -s "$B/tb-go-arm64" "$B/tb-go-arm64.2" && say "go (fresh build cache): identical" || say "go: differ"

say "## dependencies"
say "bun: package.json runtime dependencies: $(bun -e 'console.log(Object.keys(require("./package.json").dependencies ?? {}).length)'); dev packages in bun.lock: $(bun -e 'const t = await Bun.file("bun.lock").text(); console.log(Object.keys(Bun.JSONC ? Bun.JSONC.parse(t).packages : eval("(" + t + ")").packages).length)')"

say "## hardened runtime (ad hoc sign --options runtime, no entitlements), then run help"
for b in tb-bun tb-go; do
  cp "$B/$b" "$B/$b-hr"
  codesign --force --options runtime --sign - "$B/$b-hr"
  if out=$(cd / && "$B/$b-hr" help 2>&1 < /dev/null); then say "$b: runs ($(echo "$out" | head -1 | cut -c1-60))"; else say "$b: fails, exit $? ($(echo "$out" | head -2 | tr '\n' ' ' | cut -c1-160))"; fi
done
cp "$B/tb-bun" "$B/tb-bun-jit"
codesign --force --options runtime --entitlements app/engine.entitlements --sign - "$B/tb-bun-jit"
(cd / && "$B/tb-bun-jit" help > /dev/null 2>&1 < /dev/null) && say "tb-bun with allow-jit: runs" || say "tb-bun with allow-jit: fails"

say "## agents: start (1,000 finished items held)"
HB=$T/hb HG=$T/hg
mkdir -p "$HB" "$HG"
start() {
  local home=$1 log=$2
  shift 2
  local s
  s=$(now)
  HOME=$home SPIKE_ITEMS=1000 "$@" > "$log" 2>&1 &
  PID=$!
  for _ in $(seq 600); do grep -q '^ready' "$log" && break; sleep 0.1; done
  grep -q '^ready' "$log" || { cat "$log"; exit 1; }
  READY=$(perl -e 'printf "%.2f", $ARGV[1] - $ARGV[0]' "$s" "$(now)")
}
start "$HB" "$T/agent-bun.log" "$B/agent-bun"
PB=$PID
say "bun agent ready in ${READY} s ($(cat "$T/agent-bun.log"))"
start "$HG" "$T/agent-go.log" "$B/tb-go" agent run
PG=$PID
say "go agent ready in ${READY} s ($(cat "$T/agent-go.log"))"
trap 'kill $PB $PG 2> /dev/null || true' EXIT
SB="$HB/Library/Application Support/taskbox/agent.sock"
SG="$HG/Library/Application Support/taskbox/agent.sock"

say "## correctness: each CLI against each agent"
summ() { bun -e 'const v = JSON.parse(await Bun.stdin.text()); console.log(`ok=${v.ok} install=${v.install} shown=${v.items.length} older=${v.older ?? 0} agent=${v.agent}`)'; }
say "bun CLI -> bun agent: $(cd / && HOME=$HB "$B/tb-bun" status --json | summ)"
say "go CLI  -> go agent:  $(cd / && HOME=$HG "$B/tb-go" status --json | summ)"
say "bun CLI -> go agent:  $(cd / && HOME=$HG "$B/tb-bun" status --json | summ)"
say "go CLI  -> bun agent: $(cd / && HOME=$HB "$B/tb-go" status --json | summ)"

sleep 10
say "## idle, both at once, 180 s (agent turn every 5 s)"
"$B/drive" idle "$PB" 180 > "$T/idle-bun.txt" &
I1=$!
"$B/drive" idle "$PG" 180 > "$T/idle-go.txt" &
I2=$!
top -l 2 -s 120 -stats pid,command,cpu,idlew,power,mem -pid "$PB" -pid "$PG" > "$T/top.txt" 2>&1 || true
wait $I1 $I2
say "bun $(cat "$T/idle-bun.txt")"
say "go  $(cat "$T/idle-go.txt")"
say "top (2nd sample, over 120 s): $(awk '/^PID/{n++} n==2' "$T/top.txt" | tr -s ' ' | tr '\n' '|')"
for p in $PB $PG; do say "footprint $p: $(footprint -p "$p" 2>&1 | grep -iE 'phys_footprint|^ *Footprint|footprint:' | head -2 | tr -s ' \n' ' ' || true)"; done

say "## CLI cold start, 200 runs each (3 warm-up), cwd /"
for c in help "status --json"; do
  say "bun $(HOME=$HB "$B/drive" cold 200 -- "$B/tb-bun" $c)"
  say "go  $(HOME=$HG "$B/drive" cold 200 -- "$B/tb-go" $c)"
done
say "bun agent RSS now: $(ps -o rss= -p $PB) KB; go: $(ps -o rss= -p $PG) KB"

say "## load, one agent at a time: 4 clients asking view flat out + 4 submits/s, 60 s"
say "bun $("$B/drive" load "$SB" "$PB" 60 4 4)"
say "go  $("$B/drive" load "$SG" "$PG" 60 4 4)"
sleep 15
say "after 15 s quiet: bun rss $(ps -o rss= -p $PB) KB; go rss $(ps -o rss= -p $PG) KB"

kill $PB $PG
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && { echo '```'; cat "$OUT"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
