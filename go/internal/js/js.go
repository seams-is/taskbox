// Package js does what the TypeScript CLI leans on JavaScript for, the same way: string widths and slices in UTF-16
// units, Math.round, toFixed, Number(), toLocaleString("en"), String(), and JSON written as JSON.stringify writes
// it. The CLI's words come out byte for byte as the TypeScript CLI's.
package js

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// Len is s.length: its UTF-16 units.
func Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// PadEnd is s.padEnd(n).
func PadEnd(s string, n int) string {
	if l := Len(s); l < n {
		return s + strings.Repeat(" ", n-l)
	}
	return s
}

// PadStart is s.padStart(n).
func PadStart(s string, n int) string {
	if l := Len(s); l < n {
		return strings.Repeat(" ", n-l) + s
	}
	return s
}

// Slice is s.slice(0, n): at most n UTF-16 units (a pair it would split is dropped whole).
func Slice(s string, n int) string {
	k := 0
	for i, r := range s {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if k+w > n {
			return s[:i]
		}
		k += w
	}
	return s
}

// Round is Math.round: half up, toward +Infinity.
func Round(f float64) float64 {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return f
	}
	return math.Floor(f + 0.5)
}

// ToFixed is n.toFixed(d) for d of 0 to 20: the exact value rounded half up, as the spec says (Go's own rounding
// is half to even).
func ToFixed(f float64, d int) string {
	if math.IsNaN(f) {
		return "NaN"
	}
	if math.Abs(f) >= 1e21 || math.IsInf(f, 0) {
		return copy.Num(f)
	}
	neg := f < 0
	if neg {
		f = -f
	}
	exact := strconv.FormatFloat(f, 'f', 1100, 64) // every binary fraction ends: these are all its digits
	whole, frac, _ := strings.Cut(exact, ".")
	frac += strings.Repeat("0", d+1)
	digits := []byte(whole + frac[:d])
	if frac[d] >= '5' {
		i := len(digits) - 1
		for ; i >= 0; i-- {
			if digits[i] == '9' {
				digits[i] = '0'
				continue
			}
			digits[i]++
			break
		}
		if i < 0 {
			digits = append([]byte{'1'}, digits...)
		}
	}
	w := len(digits) - d
	out := string(digits[:w])
	if d > 0 {
		out += "." + string(digits[w:])
	}
	if neg && strings.Trim(out, "0.") != "" {
		out = "-" + out
	}
	return out
}

var decimal = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)
var based = regexp.MustCompile(`^0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)$`)

// Number is Number(s): NaN for anything JavaScript wouldn't read as a number, 0 for blank.
func Number(s string) float64 {
	t := strings.TrimFunc(s, isSpace)
	switch {
	case t == "":
		return 0
	case t == "Infinity" || t == "+Infinity":
		return math.Inf(1)
	case t == "-Infinity":
		return math.Inf(-1)
	case based.MatchString(t):
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[t[1]]
		v, err := strconv.ParseUint(t[2:], base, 64)
		if err != nil {
			f, _ := strconv.ParseFloat(t, 64) // past 2^64, as hex: near enough for a flag
			return f
		}
		return float64(v)
	case decimal.MatchString(t):
		v, err := strconv.ParseFloat(t, 64)
		if err != nil && !strings.Contains(err.Error(), "range") {
			return math.NaN()
		}
		return v
	}
	return math.NaN()
}

// JavaScript's white space and line terminators, as trim() takes them off.
func isSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// Trim is s.trim().
func Trim(s string) string { return strings.TrimFunc(s, isSpace) }

// IsInteger is Number.isInteger.
func IsInteger(f float64) bool { return !math.IsInf(f, 0) && !math.IsNaN(f) && f == math.Trunc(f) }

// Grouped is n.toLocaleString("en") for a whole number: 1,234,567.
func Grouped(f float64) string {
	s := copy.Num(math.Abs(f))
	if strings.ContainsAny(s, ".e") {
		s = strconv.FormatFloat(math.Abs(f), 'f', -1, 64)
	}
	whole, frac, _ := strings.Cut(s, ".")
	var b strings.Builder
	for i, c := range whole {
		if i > 0 && (len(whole)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(c)
	}
	out := b.String()
	if frac != "" {
		if len(frac) > 3 {
			frac = strings.TrimRight(ToFixed(math.Abs(f), 3)[len(whole)+1:], "0")
		}
		if frac != "" {
			out += "." + frac
		}
	}
	if f < 0 {
		out = "-" + out
	}
	return out
}

// String is String(v) of a JSON value as it was read: a string as it is, a number as JavaScript writes it, and
// "undefined" for none.
func String(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "undefined"
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return "undefined"
	}
	return stringOf(v)
}

func stringOf(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return copy.Num(x)
	case bool:
		return strconv.FormatBool(x)
	case nil:
		return "null"
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = stringOf(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// Truthy is a JSON value's truthiness as JavaScript tests it; none is false.
func Truthy(raw json.RawMessage) bool {
	s := string(bytes.TrimSpace(raw))
	switch s {
	case "", "false", "null", `""`, "0", "-0":
		return false
	}
	if s[0] == '-' || (s[0] >= '0' && s[0] <= '9') {
		f, err := strconv.ParseFloat(s, 64)
		return err != nil || f != 0
	}
	return true
}

// Marshal is JSON.stringify(v): no HTML escapes (Go's default writes < as <), no newline after.
func Marshal(v any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		panic("js.Marshal: " + err.Error())
	}
	return unescapeSeparators(bytes.TrimSuffix(b.Bytes(), []byte("\n")))
}

// unescapeSeparators writes U+2028 and U+2029 as they are, as JSON.stringify does: Go's encoder escapes them
// always, for JSONP, whatever SetEscapeHTML says.
func unescapeSeparators(b []byte) []byte {
	if !bytes.Contains(b, []byte(`\u202`)) {
		return b
	}
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); i++ {
		if b[i] != '\\' || i+1 >= len(b) {
			out = append(out, b[i])
			continue
		}
		if i+5 < len(b) && string(b[i+1:i+5]) == "u202" && (b[i+5] == '8' || b[i+5] == '9') {
			out = append(out, string(rune(0x2020+rune(b[i+5]-'0')))...)
			i += 5
			continue
		}
		out = append(out, b[i], b[i+1]) // an escape: the byte after the backslash is never the start of one
		i++
	}
	return out
}

// Obj is an object whose keys keep the order they were put in, as a JavaScript object literal's do.
type Obj []KV

// KV is one key of an Obj, and its value.
type KV struct {
	K string
	V any
}

// MarshalJSON writes the keys in order.
func (o Obj) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, kv := range o {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(Marshal(kv.K))
		b.WriteByte(':')
		b.Write(Marshal(kv.V))
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// With is o with more keys after its own.
func (o Obj) With(more ...KV) Obj { return append(append(Obj{}, o...), more...) }
