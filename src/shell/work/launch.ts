// How a command starts, the same on the host and in a VM: a login shell as the box's user (or the guest's),
// so the command gets that user's own PATH. Variables come in on stdin, never as arguments, so no process
// list shows a secret. The shell says "workshop:started" just before it becomes the command: until then any
// failure (the folder, a command not found) is a failed launch, never the command's own result.
export const STARTED = "workshop:started";

// not copy: a script, run before a job's command
export const LAUNCH = [
  'eval "$(cat)" || exit 126',
  'mkdir -p -- "$WORKSHOP_WORK" && cd -- "$WORKSHOP_WORK" || exit 126',
  `command -v -- "$1" >/dev/null 2>&1 || { printf 'workshop: %s: command not found\\n' "$1" >&2; exit 127; }`, // not copy: a script
  `printf '%s\\n' '${STARTED}' >&2`,
  'exec "$@" </dev/null',
].join("\n");

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

// The variables, as the lines LAUNCH reads on stdin.
export function exportsOf(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `export ${k}=${quote(v)}\n`) // not copy: a script's lines
    .join("");
}

export const launchArgv = (loginShell: string[], command: string[]) => [...loginShell, LAUNCH, "workshop", ...command];
