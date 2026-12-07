// The PR check's search of a diff's added lines for real emails, tailnet names, and the extra words
// the repo's secret names (people's names, home folders, private repos).

// The words this module prints.
const say = {
  namesEmail: (email: string) => `an email address: ${email}`,
  namesTailnet: (name: string) => `a tailnet name: ${name}`,
  namesListed: "a name the repo's NAME_SEARCH lists",
} as const;

export interface Hit {
  file: string;
  line: number;
  what: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const OK_EMAIL = /@(users\.noreply\.github\.com|anthropic\.com|openssh\.com|example\.(com|org|net))$/i;
const TAILNET = /\b[a-z0-9.-]+\.ts\.net\b/gi;

export function findNames(diff: string, extra: string[] = []): Hit[] {
  const words = extra.map((w) => w.trim()).filter((w) => w.length >= 3);
  const hits: Hit[] = [];
  let file = "";
  let line = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      file = l.slice(4).replace(/^b\//, "");
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) {
      line = Number(h[1]) - 1;
      continue;
    }
    if (l.startsWith("-")) continue;
    line++;
    if (!l.startsWith("+")) continue;
    const t = l.slice(1);
    const hit = (what: string) => hits.push({ file, line, what });
    for (const m of t.matchAll(EMAIL)) if (!OK_EMAIL.test(m[0])) hit(say.namesEmail(m[0]));
    for (const m of t.matchAll(TAILNET)) if (!/(^|[.-])(example|x)[.-]/.test(m[0])) hit(say.namesTailnet(m[0]));
    for (const w of words) if (t.toLowerCase().includes(w.toLowerCase())) hit(say.namesListed);
  }
  return hits;
}
