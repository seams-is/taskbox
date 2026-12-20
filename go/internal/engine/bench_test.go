package engine

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// The engine's hot paths, as test/bench.test.ts times them in Bun, on the same models (test/engine-trace.ts
// writes them beside the trace). CI prints both on the same runner.

type benchModel struct {
	Now   int64  `json:"now"`
	Model *Model `json:"model"`
}

type benchFile struct {
	Empty, Small, Big benchModel
	Bun               map[string]float64
}

func benchModels(tb testing.TB) benchFile {
	path := os.Getenv("TASKBOX_ENGINE_TRACE")
	if path == "" {
		if os.Getenv("CI") != "" {
			tb.Fatal("TASKBOX_ENGINE_TRACE isn't set: CI makes it with test/engine-trace.ts before go test")
		}
		tb.Skip("no trace: set TASKBOX_ENGINE_TRACE (see test/engine-trace.ts)")
	}
	b, err := os.ReadFile(path + ".bench.json")
	if err != nil {
		tb.Fatal(err)
	}
	var out benchFile
	if err := json.Unmarshal(b, &out); err != nil {
		tb.Fatal(err)
	}
	return out
}

func best(runs int, f func()) time.Duration {
	t := time.Duration(1<<63 - 1)
	for range runs {
		s := time.Now()
		f()
		t = min(t, time.Since(s))
	}
	return t
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// As in Bun: step(tick) is linear in items, and an idle tick checks 3 guards whatever the history.
func TestBenchStepTick(t *testing.T) {
	f := benchModels(t)
	tick := &Event{Type: "tick"}
	for name, b := range map[string]benchModel{"empty": f.Empty, "small": f.Small, "big": f.Big} {
		Step(b.Model, tick, b.Now)
		Scanned.Store(0)
		if r := Step(b.Model, tick, b.Now); len(r.Fired) != 0 {
			t.Fatalf("%s: an idle tick fired %v", name, r.Fired)
		}
		if n := Scanned.Load(); n != 3 {
			t.Errorf("%s: an idle tick checked %d guards, want 3", name, n)
		}
	}
	small, big := f.Small, f.Big
	t200 := best(5, func() { Step(small.Model, tick, small.Now) })
	t2000 := best(5, func() { Step(big.Model, tick, big.Now) })
	t.Logf("bench: go step(tick) %.2f ms at 200 items, %.2f ms at 2,000", ms(t200), ms(t2000))
	stat := best(5, func() { json.Marshal(Status(big.Model, big.Now)) })
	view := best(5, func() { ViewOf(big.Model, big.Now) })
	save := best(5, func() { json.Marshal(Stored(big.Model)) })
	t.Logf("bench: go at 2,000 items: status+JSON %.2f ms, view %.2f ms, stored+JSON %.2f ms", ms(stat), ms(view), ms(save))
	u := f.Bun
	t.Logf("bench: bun step(tick) %.2f ms at 200 items, %.2f ms at 2,000; at 2,000 items: status+JSON %.2f ms, view %.2f ms, stored+JSON %.2f ms", u["tick200"], u["tick2000"], u["status2000"], u["view2000"], u["stored2000"])
	if ms(t2000)/max(ms(t200), 0.05) > 25 {
		t.Errorf("step(tick) grows faster than linearly: %.2f ms at 200, %.2f at 2,000", ms(t200), ms(t2000))
	}
}

func BenchmarkStepTick2000(b *testing.B) {
	m := benchModels(b).Big
	tick := &Event{Type: "tick"}
	for b.Loop() {
		Step(m.Model, tick, m.Now)
	}
}
