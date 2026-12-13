# Sourced by Workshop's bash scripts, after set -euo pipefail. It gives each script the same three habits:
#   step "doing X" ["what to do if it fails"]   says what runs next, live, on stderr
#   fail "what happened. What to do."            stops the script with that, naming the step
#   remove_at_exit PATH                          deletes PATH however the script ends (done, failed or ^C)
# A command that fails without fail is reported too: the step, the command, its exit status and the step's hint.
# Works with macOS's own bash (3.2): no associative arrays, empty arrays guarded.
TB_SCRIPT=${TB_SCRIPT:-$(basename "$0")}
TB_STEP="starting"
TB_HINT=""
TB_CMD=""
TB_REPORTED=""
TB_REMOVE=()

step() {
  TB_STEP=$1
  TB_HINT=${2:-}
  printf '%s: %s ...\n' "$TB_SCRIPT" "$1" >&2
}

fail() {
  TB_REPORTED=1
  printf '%s: failed while %s: %s\n' "$TB_SCRIPT" "$TB_STEP" "$1" >&2
  exit 1
}

remove_at_exit() { TB_REMOVE+=("$1"); }

tb_exit() {
  local code=$?
  set +e
  if [ "$code" -ne 0 ] && [ -z "$TB_REPORTED" ]; then
    if [ "$code" -ge 129 ] && [ "$code" -le 143 ]; then
      printf '%s: stopped while %s (signal). Nothing after that step ran; run it again when ready.\n' "$TB_SCRIPT" "$TB_STEP" >&2
    else
      printf '%s: failed while %s: `%s` exited %s. The lines above say why.%s\n' "$TB_SCRIPT" "$TB_STEP" "$TB_CMD" "$code" "${TB_HINT:+ $TB_HINT}" >&2
    fi
  fi
  local p
  for p in ${TB_REMOVE[@]+"${TB_REMOVE[@]}"}; do /bin/rm -rf -- "$p"; done
  exit "$code"
}

set -E
trap 'TB_CMD=$BASH_COMMAND' ERR
trap tb_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
