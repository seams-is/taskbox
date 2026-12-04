#!/bin/bash
# Spike 9: on the headless box, as its logged-in user, with no display attached (Screen Sharing
# disconnected): do Blender and Unreal start and render, and can a signed app screenshot, click
# and type into them? Run over ssh as the box's logged-in user:  bash headless.sh APP_DIR
#   APP_DIR holds TaskboxSpike.app (spikes/app/build.sh), granted Screen Recording and Accessibility.
# Changes: starts Blender (--factory-startup, so no prefs are read or saved) and the Unreal Editor
# (no project; it writes its usual caches under ~/Library), then quits both. Renders, screenshots and
# logs go to a temp folder that is printed and kept for you to look at; delete it after.
set -u
app=${1:?folder holding TaskboxSpike.app}/TaskboxSpike.app
out=$(mktemp -d /tmp/taskbox-spike9.XXXX); log=$out/run.log
say() { echo "$(date +%H:%M:%S) $*" | tee -a "$log"; }
spike() { /usr/bin/open -W -n "$app" --args "$@" --log="$out/app.log"; cat "$out/app.log" | tee -a "$log"; }
started=()
cleanup() { for p in "${started[@]}"; do kill "$p" 2>/dev/null; done; say "quit what this started; results in $out"; }
trap cleanup EXIT

say "console user: $(/usr/bin/stat -f %Su /dev/console); me: $(id -un)"
say "displays:"; /usr/sbin/system_profiler SPDisplaysDataType 2>/dev/null | grep -E 'Chipset|Resolution|Display Type|Online|Virtual' | tee -a "$log"
spike shot - "$out/display.png"

blender=$(ls -d /Applications/Blender*.app 2>/dev/null | head -1)/Contents/MacOS/Blender
if [ -x "$blender" ]; then
  for eng in CYCLES BLENDER_EEVEE_NEXT BLENDER_EEVEE; do
    "$blender" -b --factory-startup -E "$eng" -o "$out/blender-$eng-#" -F PNG -f 1 >"$out/blender-$eng.txt" 2>&1
    say "blender -b $eng: exit=$? file=$(ls "$out"/blender-$eng-1.png 2>/dev/null || echo none)"
  done
  /usr/bin/open -n -a "${blender%/Contents/MacOS/Blender}" --args --factory-startup; sleep 25
  started+=("$(pgrep -n -f "$blender")")
  spike shot Blender "$out/blender-gui-before.png"
  # Click the middle of the window to focus the 3D view, then type "n" (toggles its sidebar): a visible, unsaved change.
  geo=$(grep -o 'frame=([^)]*)' "$out/app.log" | head -1)
  say "Blender window $geo (click and type use its centre from the shot log; adjust by hand if empty)"
  read -r x y w h <<<"$(echo "$geo" | tr -c '0-9. \n' ' ' | awk '{print $1, $2, $3, $4}')"
  [ -n "${w:-}" ] && spike click "$(echo "$x + $w/2" | bc)" "$(echo "$y + $h/2" | bc)"
  spike type n; sleep 2
  spike shot Blender "$out/blender-gui-after.png"
else say "no Blender in /Applications"; fi

ue=$(ls -d "/Users/Shared/Epic Games"/UE_*/Engine/Binaries/Mac/UnrealEditor.app 2>/dev/null | tail -1)
if [ -n "$ue" ]; then
  /usr/bin/open -n "$ue"; say "Unreal Editor started ($ue), waiting 120 s for the project browser"; sleep 120
  started+=("$(pgrep -n -f UnrealEditor)")
  spike shot Unreal "$out/unreal.png"
else say "no Unreal Editor under /Users/Shared/Epic Games"; fi
