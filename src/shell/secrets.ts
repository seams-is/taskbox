// Secrets never leave a Mac in what Workshop shows about itself (its log, about, a report): private keys, GitHub's tokens,
// signed tokens, tunnel tokens, runner configs, Authorization headers, name=value pairs whose name says secret and
// passwords in URLs are cut out of the text, whatever wrote them, and so is each value given. The log is cut as it
// is written, and again before a line leaves the Mac (telemetry.md §5).
// Hashes stay: a sha256 pin or digest (64 hex) names bytes and lets no one in, and jobs, archives and keys are
// matched by them. So do job ids, times and paths.
import { say } from "../copy/copy.ts";

const SECRET_NAME = "[A-Za-z0-9_.-]*?(?:token|secret|passw(?:or)?d|pwd|key|credentials?|jitconfig)";
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, say("scrub.private-key")],
  // A key's end with no start: a read that began partway through it. Its base64 lines go with it.
  [/(^[A-Za-z0-9+/=]*\n)*-----END [A-Z ]*PRIVATE KEY-----/gm, say("scrub.private-key")],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, say("scrub.token")],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, say("scrub.token")], // a JWT, such as a GitHub App's
  // base64 JSON: a Cloudflare tunnel token (eyJ…), a runner's JIT config ({".runner"… is eyIu…), JSON that starts
  // with a newline (ew…).
  [/\be[wy][A-Za-z0-9+/_-]{40,}={0,2}/g, say("scrub.token")],
  // An Authorization header's credentials, whatever the scheme, and a bearer token anywhere.
  [/\b(Authorization["']?\s*[:=]\s*["']?)(?!\[)(?:[A-Za-z]+\s+)?[^\s"',;]+/gi, `$1${say("scrub.secret")}`],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/g, `$1${say("scrub.secret")}`],
  // The runner's own flag.
  [/(--jitconfig[=\s]+)(?!\[)[^\s"']+/g, `$1${say("scrub.secret")}`],
  // name=value, and "name": "value" in JSON, where the name says token, secret, password, key, credential or jitconfig.
  [new RegExp(`\\b(${SECRET_NAME})=(?!\\[)[^\\s&"',;]+`, "gi"), `$1=${say("scrub.secret")}`],
  [new RegExp(`("${SECRET_NAME}"\\s*:\\s*")(?!\\[)[^"]+"`, "gi"), `$1${say("scrub.secret")}"`],
  // A URL's user:password.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)(?!\[)[^\s/@]+@/gi, `$1${say("scrub.secret")}@`],
];

export function scrub(text: string, known: Iterable<string> = []): string {
  let t = text;
  for (const k of known) if (k.length >= 8) t = t.split(k).join(say("scrub.secret"));
  for (const [re, by] of PATTERNS) t = t.replace(re, by);
  return t;
}
