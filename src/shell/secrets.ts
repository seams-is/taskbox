// Secrets never leave a Mac in what taskbox shows about itself (its log, about, a report): private keys, GitHub's tokens,
// signed tokens and tunnel tokens are cut out of the text, whatever wrote them, and so is each value given.
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key removed]"],
  // A key's end with no start: a read that began partway through it. Its base64 lines go with it.
  [/(^[A-Za-z0-9+/=]*\n)*-----END [A-Z ]*PRIVATE KEY-----/gm, "[private key removed]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[token removed]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[token removed]"], // a JWT, such as a GitHub App's
  [/\beyJ[A-Za-z0-9+/_-]{40,}={0,2}/g, "[token removed]"], // base64 JSON, such as a Cloudflare tunnel token
];

export function scrub(text: string, known: Iterable<string> = []): string {
  let t = text;
  for (const k of known) if (k.length >= 8) t = t.split(k).join("[secret removed]");
  for (const [re, by] of PATTERNS) t = t.replace(re, by);
  return t;
}
