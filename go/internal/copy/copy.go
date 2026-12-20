// Package copy holds every user-facing line taskbox says, as plain text with {slots}, one entry per id: the same
// table as src/copy (generated from it into copy_gen.go). Say is how Go prints one.
package copy

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Entry is one line: its kind (label, progress, fix or bug), its text, and whether the app shows it itself.
type Entry struct {
	Kind string
	Text string
	App  bool
}

var (
	slot      = regexp.MustCompile(`\{([A-Za-z]+)\}`)
	ownRe     = regexp.MustCompile(ownBug)
	entries   = make(map[string]Entry, len(entryList))
	plainVerb = make(map[string]string, len(plainVerbs))
	verbSlot  = make(map[string]bool, len(verbSlots))
)

func init() {
	for _, x := range entryList {
		entries[x.id] = x.e
	}
	for _, x := range plainVerbs {
		plainVerb[x[0]] = x[1]
	}
	for _, id := range verbSlots {
		verbSlot[id] = true
	}
}

// Text is an entry's words as written, slots unfilled; ok is false for an id the table doesn't have.
func Text(id string) (string, bool) {
	e, ok := entries[id]
	return e.Text, ok
}

// Say gives an entry's words with its slots filled in: kv is each slot's name, then its value (a string or a
// number). {BUG} is filled in here. A value that already says where to report a bug drops the entry's own "this
// is {BUG}", so the link is given once. An id the table doesn't have is a bug in the caller: it panics, as say()
// throws.
func Say(id string, kv ...any) string {
	e, ok := entries[id]
	if !ok {
		panic("copy: no entry " + strconv.Quote(id))
	}
	vals := make(map[string]string, len(kv)/2)
	nested := false
	for i := 0; i+1 < len(kv); i += 2 {
		v := str(kv[i+1])
		vals[kv[i].(string)] = v
		if strings.Contains(v, Bug) {
			nested = true
		}
	}
	text := e.Text
	if nested {
		if m := ownRe.FindStringSubmatchIndex(text); m != nil {
			end := m[1]
			if m[2] >= 0 {
				end = m[2]
			}
			text = text[:m[0]] + text[end:]
		}
	}
	if !strings.Contains(text, "{") {
		return text
	}
	return slot.ReplaceAllStringFunc(text, func(s string) string {
		k := s[1 : len(s)-1]
		if k == "BUG" {
			return Bug
		}
		v, ok := vals[k]
		if !ok {
			v = "undefined"
		}
		if k == "type" && verbSlot[id] {
			if p, ok := plainVerb[v]; ok {
				return p
			}
			return strings.ReplaceAll(v, "-", " ")
		}
		return v
	})
}

// Slots is the slot names a text uses, {BUG} included, in order of first use.
func Slots(text string) []string {
	var out []string
	seen := map[string]bool{}
	for _, m := range slot.FindAllStringSubmatch(text, -1) {
		if !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

// IDs is every id in the table.
func IDs() []string {
	out := make([]string, 0, len(entries))
	for id := range entries {
		out = append(out, id)
	}
	return out
}

// str is a slot's value as String() gives it in TypeScript.
func str(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return Num(x)
	case bool:
		return strconv.FormatBool(x)
	case nil:
		return "undefined"
	case fmt.Stringer:
		return x.String()
	}
	return fmt.Sprint(v)
}

// Num is a number as JavaScript writes it: 8, 1.5, 1e+21.
func Num(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	a := math.Abs(f)
	if a >= 1e-6 && a < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	s := strconv.FormatFloat(f, 'e', -1, 64) // 1e+21, 1.5e-07
	mant, exp, _ := strings.Cut(s, "e")
	sign := exp[0]
	exp = strings.TrimLeft(exp[1:], "0")
	return mant + "e" + string(sign) + exp
}
