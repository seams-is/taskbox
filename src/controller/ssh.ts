// The one way to reach a box: /usr/bin/ssh as the box's agent account over Tailscale SSH, no key or password offered, the paired host key only, no forwarding or terminal,
// in run.ts's fixed environment, with a time limit. The address is checked to be the box's Tailscale address.
import { commandFor, words } from "../shell.ts";
import { ACCOUNT, NODE } from "./home.ts";
import type { RunResult, Runner } from "./run.ts";
import { isTailscaleAddress } from "./tailscale.ts";

export const SSH = "/usr/bin/ssh";
export const AGENT_DEFAULT = "taskbox-agent";

const V261 = /^(?:hello|status --json|jobs [1-9]\d{0,3} --json|log --json|check --json)$/;

export const sendable = (line: string): boolean => V261.test(line) || "args" in commandFor(line);

// A word with a space goes in double quotes; the line must split back into the same words with the shell's own filter, or nothing is sent.
export function remoteLine(ws: readonly string[]): string {
  const line = ws.map((w) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : `"${w}"`)).join(" ");
  const back = words(line);
  if (!back || back.length !== ws.length || back.some((w, i) => w !== ws[i])) throw new Error("words the box's shell can't take");
  return line;
}

export interface Target {
  address: string;
  node: string;
  knownHosts: string;
  user: string;
}

// ssh splits an unquoted value on whitespace and the folder is in "Application Support", so the path goes in double quotes;
// ssh expands %-tokens, so % is doubled. A path ssh can't take whole is refused.
export function sshPath(p: string): string {
  if (!p.startsWith("/") || /["\\\x00-\x1f\x7f]/.test(p)) throw new Error("not a path ssh can take");
  return `"${p.replace(/%/g, "%%")}"`;
}

export function sshOptions(t: Target, connectTimeoutS = 10): string[] {
  const o = (k: string, v: string | number) => ["-o", `${k}=${v}`];
  return [
    "-F", "/dev/null", "-n", "-l", t.user,
    ...o("BatchMode", "yes"), ...o("IdentitiesOnly", "yes"), ...o("IdentityFile", "none"), ...o("IdentityAgent", "none"), ...o("PKCS11Provider", "none"), ...o("PasswordAuthentication", "no"), ...o("KbdInteractiveAuthentication", "no"),
    ...o("StrictHostKeyChecking", "yes"), ...o("UserKnownHostsFile", sshPath(t.knownHosts)), ...o("GlobalKnownHostsFile", "/dev/null"), ...o("HostKeyAlias", t.node), ...o("HostKeyAlgorithms", "ssh-ed25519"), ...o("CheckHostIP", "no"), ...o("UpdateHostKeys", "no"), ...o("VerifyHostKeyDNS", "no"), ...o("KnownHostsCommand", "none"),
    ...o("ClearAllForwardings", "yes"), ...o("ForwardAgent", "no"), ...o("ForwardX11", "no"), ...o("Tunnel", "no"), ...o("PermitLocalCommand", "no"), ...o("ProxyCommand", "none"), ...o("ProxyJump", "none"), ...o("ControlMaster", "no"), ...o("ControlPath", "none"),
    ...o("EscapeChar", "none"), ...o("RequestTTY", "no"), ...o("LogLevel", "ERROR"),
    ...o("ConnectTimeout", connectTimeoutS), ...o("ConnectionAttempts", 1), ...o("ServerAliveInterval", 5), ...o("ServerAliveCountMax", 3),
  ];
}

export type SshFailure = "host-key" | "refused" | "no-account" | "offline" | "timeout" | "too-big" | "failed";
export type SshResult = { ok: true; stdout: string; code: number } | { ok: false; why: SshFailure; code: number | null; said?: string };

// ssh's words on stderr (exit 255) name the cause; the rest of stderr is the box's and is never shown.
function cause(r: RunResult): SshFailure {
  if (r.timedOut) return "timeout";
  if (r.tooBig) return "too-big";
  const e = r.stderr;
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No ED25519 host key is known|Host key for .* has changed/i.test(e)) return "host-key";
  if (/unknown user|look up local user|no such user|user .* does not exist/i.test(e)) return "no-account";
  if (/Permission denied|Too many authentication failures|tailnet policy does not permit/i.test(e)) return "refused";
  if (/timed out|No route to host|Network is unreachable|Connection refused|Connection reset|Connection closed/i.test(e)) return "offline";
  return "failed";
}

export interface Ssh {
  run: Runner;
  path?: string;
}

// exit 255 is ssh's own failure; any other code is the command's, its stdout data for the caller.
// limitMs 0 with onLine: a stream, each line handed over as it comes, until the box ends it.
export async function boxCall(d: Ssh, t: Target, line: string, limitMs: number, maxBytes = 2_000_000, onLine?: (l: string) => void): Promise<SshResult> {
  if (!isTailscaleAddress(t.address)) throw new Error("not a Tailscale address");
  if (!NODE.test(t.node)) throw new Error("not a StableNodeID");
  if (typeof t.user !== "string" || !ACCOUNT.test(t.user)) throw new Error("not an account name");
  if (!sendable(line)) throw new Error("not a command the controller sends");
  if (!limitMs && !onLine) throw new Error("only a stream runs with no time limit");
  const connect = limitMs ? Math.max(1, Math.min(10, Math.floor(limitMs / 2000))) : 10;
  const r = await d.run([d.path ?? SSH, ...sshOptions(t, connect), "--", t.address, line], { limitMs, maxBytes, ...(onLine ? { onLine } : {}) });
  if (r.timedOut || r.tooBig || r.code === 255 || r.code === null) {
    // With exit 255 the last stderr line is ssh's or Tailscale's own, so it is shown, cleaned and cut.
    const said = r.code === 255 ? r.stderr.trim().split("\n").at(-1)?.replace(/[^\x20-\x7e]/g, "").slice(0, 160) : undefined;
    return { ok: false, why: cause(r), code: r.code, ...(said ? { said } : {}) };
  }
  return { ok: true, stdout: r.stdout, code: r.code };
}
