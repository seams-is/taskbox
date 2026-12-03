// The loop's log. Secrets are registered once and replaced wherever they
// appear, so a token or runner config can never reach the file.
import { appendFileSync, chmodSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { type Clock, realClock } from "./clock.ts";
import { guard as guardText } from "./copy/index.ts";

// Rotates to <file>.1 at 5 MB, replacing the old one, so the two never pass 10 MB. taskbox logs reads both.
export const LOG_ROTATE_BYTES = 5_000_000;
export function rotate(file: string, max = LOG_ROTATE_BYTES): boolean {
  try {
    if (statSync(file).size < max) return false;
    renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}

export const LOG_LINES_KEPT = 10_000;

const SHAPES = [/gh[pousr]_[A-Za-z0-9]{20,}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, /ey[IJ][A-Za-z0-9+/=_.-]{20,}/g];
export function shaped(text: string): string {
  return SHAPES.reduce((out, re) => out.replace(re, guardText.redacted), text);
}

export class Log {
  readonly secrets = new Set<string>();
  readonly lines: string[] = [];

  constructor(
    private file?: string,
    private mirror?: (line: string) => void,
    private maxBytes = LOG_ROTATE_BYTES,
    private clock: Pick<Clock, "now"> = realClock,
    private mode?: number, // set: the file is put back to it on the first write and after each rotation, whatever made it
  ) {}
  private modeSet = false;

  secret(value: string): void {
    if (value.length >= 8 && shaped(value).trim() !== guardText.redacted) this.secrets.add(value);
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join(guardText.redacted);
    return shaped(out);
  }

  write(message: string): void {
    const line = `${new Date(this.clock.now()).toISOString()} ${this.redact(message)}`;
    this.lines.push(line);
    if (this.lines.length > LOG_LINES_KEPT) this.lines.splice(0, this.lines.length - LOG_LINES_KEPT);
    try {
      if (this.file) {
        if (rotate(this.file, this.maxBytes)) this.modeSet = false;
        appendFileSync(this.file, line + "\n", { mode: this.mode ?? 0o600 });
        if (this.mode !== undefined && !this.modeSet) chmodSync(this.file, this.mode);
        this.modeSet = true;
      }
      this.mirror?.(line);
    } catch {}
  }
}

// Root writes the guard's log and anyone reads it: taskbox logs --from guard runs as any account.
export function guardLog(file: string, clock: Pick<Clock, "now"> = realClock): Log {
  try {
    if ((statSync(dirname(file)).mode & 0o777) !== 0o755) chmodSync(dirname(file), 0o755);
  } catch {}
  for (const f of [file, `${file}.1`]) {
    try {
      chmodSync(f, 0o644);
    } catch {}
  }
  return new Log(file, undefined, 1_000_000, clock, 0o644);
}
