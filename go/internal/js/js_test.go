package js

import (
	"math"
	"testing"
)

// What JavaScript gives for each, checked by hand in bun.
func TestAsJavaScriptDoes(t *testing.T) {
	for _, c := range []struct {
		f    float64
		d    int
		want string
	}{{0.25, 1, "0.3"}, {1.005, 2, "1.00"}, {2.5, 0, "3"}, {1.45, 1, "1.4"}, {0, 1, "0.0"}, {12.34, 1, "12.3"}, {-1.25, 1, "-1.3"}, {99.95, 1, "100.0"}, {0.05, 1, "0.1"}} {
		if got := ToFixed(c.f, c.d); got != c.want {
			t.Errorf("(%v).toFixed(%d) = %q, want %q", c.f, c.d, got, c.want)
		}
	}
	for s, want := range map[string]float64{"4": 4, " 4 ": 4, "": 0, "0x10": 16, "1e1": 10, ".5": 0.5, "5.": 5, "-2": -2, "+3": 3, "Infinity": math.Inf(1)} {
		if got := Number(s); got != want {
			t.Errorf("Number(%q) = %v, want %v", s, got, want)
		}
	}
	for _, s := range []string{"abc", "4gb", "inf", "NaN", "0x", "1_000", "--1", "0x1p3", "1e"} {
		if got := Number(s); !math.IsNaN(got) {
			t.Errorf("Number(%q) = %v, want NaN", s, got)
		}
	}
	for f, want := range map[float64]string{1: "1", 1234: "1,234", 1234567: "1,234,567", 999: "999"} {
		if got := Grouped(f); got != want {
			t.Errorf("(%v).toLocaleString(\"en\") = %q, want %q", f, got, want)
		}
	}
	if got := Round(-0.5); got != 0 {
		t.Errorf("Math.round(-0.5) = %v", got)
	}
	if got := Round(2.5); got != 3 {
		t.Errorf("Math.round(2.5) = %v", got)
	}
	if Len("a😀") != 3 || PadEnd("😀", 4) != "😀  " || Slice("a😀b", 2) != "a" {
		t.Error("UTF-16 widths")
	}
	if got := string(Marshal(Obj{{"b", "<&>"}, {"a", 1}})); got != `{"b":"<&>","a":1}` {
		t.Errorf("Marshal = %s", got)
	}
}

// U+2028 and U+2029 as JSON.stringify writes them: as they are; an escaped backslash before "u2028" stays.
func TestMarshalLineSeparators(t *testing.T) {
	ls, ps, bs := string(rune(0x2028)), string(rune(0x2029)), `\`
	for in, want := range map[string]string{
		"a" + ls + "b" + ps + "c": `"a` + ls + "b" + ps + `c"`,
		bs + "u2028":              `"` + bs + bs + `u2028"`,
		bs + ls:                   `"` + bs + bs + ls + `"`,
		"<&>":                     `"<&>"`,
	} {
		if got := string(Marshal(in)); got != want {
			t.Errorf("Marshal(%q) = %s, want %s", in, got, want)
		}
	}
}
