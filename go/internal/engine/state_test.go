package engine

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"testing"
)

// Saved state crosses between the languages both ways, as it will when the Go agent takes over a Mac whose state
// the TypeScript one wrote, or a Mac goes back a version. Every stored() the engine's tests made (the trace):
//   - Go reads what TypeScript wrote, and writes it back the same: decoded into Go's types and encoded again,
//     no HTML escapes (as JSON.stringify), it is the same JSON, and the count that is byte for byte the same;
//   - Go writes its own stored() of the same model to TASKBOX_STATE_BOTH_WAYS, beside TypeScript's, for
//     test/state-both-ways.test.ts to load with store.ts's own reader and compare.
func TestStateBothWays(t *testing.T) {
	path := os.Getenv("TASKBOX_ENGINE_TRACE")
	if path == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("TASKBOX_ENGINE_TRACE isn't set: CI makes it with test/engine-trace.ts before go test")
		}
		t.Skip("no trace: set TASKBOX_ENGINE_TRACE (see test/engine-trace.ts)")
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out *bufio.Writer
	if p := os.Getenv("TASKBOX_STATE_BOTH_WAYS"); p != "" {
		o, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		defer o.Close()
		out = bufio.NewWriter(o)
		defer out.Flush()
	}
	encode := func(v any) []byte {
		var b bytes.Buffer
		e := json.NewEncoder(&b)
		e.SetEscapeHTML(false)
		if err := e.Encode(v); err != nil {
			t.Fatal(err)
		}
		return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
	}
	models := map[int]json.RawMessage{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 1<<20), 1<<28)
	n, same, goSame, bad := 0, 0, 0, 0
	for sc.Scan() {
		var r record
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		if r.Model != nil {
			models[*r.Model] = r.JSON
			continue
		}
		if r.Fn != "stored" {
			continue
		}
		n++
		// Go reads TypeScript's and writes it again.
		var s StoredModel
		if err := json.Unmarshal(r.Out, &s); err != nil {
			t.Errorf("Go can't read TypeScript's saved state: %v: %.300s", err, r.Out)
			bad++
			continue
		}
		again := encode(&s)
		if d := differ(r.Out, again); d != "" {
			bad++
			if bad <= 5 {
				t.Errorf("TypeScript's saved state, read and written by Go, differs: %s", d)
			}
			continue
		}
		if bytes.Equal(again, r.Out) {
			same++
		}
		// Go's own stored() of the model, for TypeScript to read.
		var ref modelRef
		json.Unmarshal(r.Args[0], &ref)
		var m Model
		if err := json.Unmarshal(models[*ref.Model], &m); err != nil {
			t.Fatal(err)
		}
		mine := encode(Stored(&m))
		if bytes.Equal(mine, r.Out) {
			goSame++
		}
		if out != nil {
			// Written by hand, Go's bytes last and as they are: json.Marshal would escape them again.
			fmt.Fprintf(out, "{\"ts\":%s,\"go\":%s}\n", r.Out, mine)
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	if n < 100 {
		t.Fatalf("only %d saved states in the trace", n)
	}
	t.Logf("saved state: %d from TypeScript read and written again by Go, %d differ, %d byte for byte the same; Go's own: %d byte for byte TypeScript's", n, bad, same, goSame)
}
