package agent

import (
	"regexp"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// Secrets never leave a Mac in what taskbox shows about itself (secrets.ts): private keys, GitHub's tokens, signed
// tokens, tunnel tokens, runner configs, Authorization headers, name=value pairs whose name says secret and
// passwords in URLs are cut out, and so is each value given. Hashes, ids, times and paths stay.

const secretName = `[A-Za-z0-9_.-]*?(?:token|secret|passw(?:or)?d|pwd|key|credentials?|jitconfig)`

type pattern struct {
	re *regexp.Regexp
	// by is what a match becomes; keep, when set, is the number of the group kept before it (the name, a prefix).
	by   string
	keep int
	// what goes between the kept group and by, and after by
	sep, tail string
}

// Go's regexp has no lookahead: each "(?!\[)" of TypeScript's patterns (don't cut what is already cut) is a check
// on the match instead (alreadyCut).
var patterns = func() []pattern {
	secret := copy.Say("scrub.secret")
	return []pattern{
		{re: regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)`), by: copy.Say("scrub.private-key")},
		{re: regexp.MustCompile(`(?m)(^[A-Za-z0-9+/=]*\n)*-----END [A-Z ]*PRIVATE KEY-----`), by: copy.Say("scrub.private-key")},
		{re: regexp.MustCompile(`\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b`), by: copy.Say("scrub.token")},
		{re: regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), by: copy.Say("scrub.token")},
		{re: regexp.MustCompile(`\be[wy][A-Za-z0-9+/_-]{40,}={0,2}`), by: copy.Say("scrub.token")},
		{re: regexp.MustCompile(`(?i)\b(Authorization["']?\s*[:=]\s*["']?)((?:[A-Za-z]+\s+)?[^\s"',;]+)`), keep: 1, by: secret},
		{re: regexp.MustCompile(`\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)`), keep: 1, by: secret},
		{re: regexp.MustCompile(`(--jitconfig[=\s]+)([^\s"']+)`), keep: 1, by: secret},
		{re: regexp.MustCompile(`(?i)\b(` + secretName + `)=([^\s&"',;]+)`), keep: 1, sep: "=", by: secret},
		{re: regexp.MustCompile(`(?i)("` + secretName + `"\s*:\s*")([^"]+)"`), keep: 1, by: secret, tail: `"`},
		{re: regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://[^\s/:@]+:)([^\s/@]+)@`), keep: 1, by: secret, tail: "@"},
	}
}()

// Scrub is text with every key and token cut out, and each known value (8 characters or more).
func Scrub(text string, known []string) string {
	secret := copy.Say("scrub.secret")
	t := text
	for _, k := range known {
		if js.Len(k) >= 8 {
			t = strings.ReplaceAll(t, k, secret)
		}
	}
	for _, p := range patterns {
		if p.keep == 0 {
			t = p.re.ReplaceAllLiteralString(t, p.by)
			continue
		}
		t = p.re.ReplaceAllStringFunc(t, func(m string) string {
			g := p.re.FindStringSubmatch(m)
			// TypeScript's (?!\[): a value that starts with "[" is one already cut, left as it is.
			if strings.HasPrefix(g[p.keep+1], "[") {
				return m
			}
			return g[p.keep] + p.sep + p.by + p.tail
		})
	}
	return t
}
