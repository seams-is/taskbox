package engine

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// The Go engine answers every call the TypeScript engine's tests made of it the same: test/engine-trace.ts records
// them, with what each gave, while bun runs test/engine-*.test.ts; this replays each here and compares. One source
// of behaviour (the TypeScript tests), every step of every walk, and no fixture to go stale: CI makes the trace
// fresh from the same commit.

type record struct {
	Fn    string            `json:"fn"`
	Args  []json.RawMessage `json:"args"`
	Out   json.RawMessage   `json:"out"`
	Model *int              `json:"model"`
	JSON  json.RawMessage   `json:"json"`
}

type modelRef struct {
	Model *int `json:"$model"`
}

func TestEqualToTypeScript(t *testing.T) {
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
	models := map[int]json.RawMessage{}
	model := func(raw json.RawMessage) (*Model, json.RawMessage) {
		var r modelRef
		if err := json.Unmarshal(raw, &r); err != nil || r.Model == nil {
			t.Fatalf("not a model reference: %.200s", raw)
		}
		js := models[*r.Model]
		var m Model
		if err := json.Unmarshal(js, &m); err != nil {
			t.Fatalf("model %d: %v", *r.Model, err)
		}
		return &m, js
	}
	count, bad := map[string]int{}, map[string]int{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 1<<20), 1<<28)
	line := 0
	for sc.Scan() {
		line++
		var r record
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatalf("line %d: %v", line, err)
		}
		if r.Model != nil {
			models[*r.Model] = r.JSON
			continue
		}
		count[r.Fn]++
		want := r.Out
		got, gotModel, err := replay(r, model)
		if _, undecodable := err.(badEvent); undecodable && r.Fn == "step" {
			// An event Go can't read at all is refused where it's read (stage 2's boundary): TypeScript must
			// have refused it too, and kept the model.
			var o struct {
				Refused *Refusal        `json:"refused"`
				Model   json.RawMessage `json:"model"`
			}
			json.Unmarshal(want, &o)
			_, in := model(r.Args[0])
			_, kept := model(o.Model)
			if o.Refused == nil || differ(in, kept) != "" {
				t.Errorf("line %d: Go can't read the event %.300s, which TypeScript took", line, r.Args[1])
				bad[r.Fn]++
			}
			count["step (unreadable, refused)"]++
			continue
		}
		if err != nil {
			t.Errorf("line %d %s: %v", line, r.Fn, err)
			bad[r.Fn]++
			continue
		}
		if r.Fn == "step" || r.Fn == "create" || r.Fn == "migrate" {
			var wantModel json.RawMessage
			if r.Fn == "step" {
				var o struct {
					Model json.RawMessage `json:"model"`
				}
				json.Unmarshal(want, &o)
				_, wantModel = model(o.Model)
				want = without(want, "model")
				got = without(got, "model")
			} else {
				_, wantModel = model(want)
				want, got = nil, nil
			}
			if d := differ(wantModel, gotModel); d != "" {
				bad[r.Fn]++
				if bad[r.Fn] <= 5 {
					t.Errorf("line %d %s(%s): model differs: %s", line, r.Fn, short(r.Args), d)
				}
				continue
			}
		}
		if d := differ(want, got); d != "" {
			bad[r.Fn]++
			if bad[r.Fn] <= 5 {
				t.Errorf("line %d %s(%s): %s", line, r.Fn, short(r.Args), d)
			}
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	fns := make([]string, 0, len(count))
	for k := range count {
		fns = append(fns, k)
	}
	slices.Sort(fns)
	for _, k := range fns {
		t.Logf("%-18s %6d calls, %d differ", k, count[k], bad[k])
	}
	for _, need := range []string{"step", "view", "status", "checkLoaded", "checkInvariants", "say", "tables"} {
		if count[need] == 0 {
			t.Errorf("the trace has no %s calls", need)
		}
	}
}

func short(args []json.RawMessage) string {
	s := fmt.Sprint(len(args), " args")
	if len(args) > 1 {
		s = string(args[1])
	}
	if len(s) > 300 {
		s = s[:300] + "..."
	}
	return s
}

func without(raw json.RawMessage, key string) json.RawMessage {
	var o map[string]json.RawMessage
	json.Unmarshal(raw, &o)
	delete(o, key)
	b, _ := json.Marshal(o)
	return b
}

func arg[T any](raw json.RawMessage) T {
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		panic(fmt.Sprintf("argument %.200s: %v", raw, err))
	}
	return v
}

// badEvent: an event that isn't one Go can read.
type badEvent struct{ error }

type stepContext struct {
	Prev    json.RawMessage `json:"prev"`
	Now     int64           `json:"now"`
	Event   Event           `json:"event"`
	Effects []Effect        `json:"effects"`
	Loading bool            `json:"loading"`
}

// replay gives the Go engine's answer to one recorded call, as JSON, and the model it gave as JSON when it gave one.
func replay(r record, model func(json.RawMessage) (*Model, json.RawMessage)) (out, m json.RawMessage, err error) {
	defer func() {
		if x := recover(); x != nil {
			err = fmt.Errorf("panic: %v", x)
		}
	}()
	a := r.Args
	var v any
	switch r.Fn {
	case "step":
		in, _ := model(a[0])
		var e Event
		if err := json.Unmarshal(a[1], &e); err != nil {
			return nil, nil, badEvent{err}
		}
		res := Step(in, &e, arg[int64](a[2]))
		m, _ = json.Marshal(res.Model)
		v = res
	case "create":
		c := Create(arg[Self](a[0]), argOr(a, 1, ""))
		m, _ = json.Marshal(c)
		return nil, m, nil
	case "migrate":
		fresh, _ := model(a[1])
		c, err := Migrate(a[0], fresh)
		if err != nil {
			return nil, nil, err
		}
		m, _ = json.Marshal(c)
		return nil, m, nil
	case "stored":
		in, _ := model(a[0])
		v = Stored(in)
	case "view":
		in, _ := model(a[0])
		v = ViewOf(in, arg[int64](a[1]))
	case "status":
		in, _ := model(a[0])
		v = status(in, arg[int64](a[1]), argOr(a, 2, true))
	case "checkLoaded":
		in, _ := model(a[0])
		v = CheckLoaded(in, arg[int64](a[1]))
	case "checkInvariants":
		in, _ := model(a[0])
		c := arg[stepContext](a[1])
		prev, _ := model(c.Prev)
		v = CheckInvariants(in, StepContext{Prev: prev, Now: c.Now, Event: &c.Event, Effects: c.Effects, Loading: c.Loading})
	case "warmUnwanted":
		in, _ := model(a[0])
		v = warmUnwanted(in)
	case "health":
		in, _ := model(a[0])
		v = Health(in, arg[int64](a[1]))
	case "capacity":
		in, _ := model(a[0])
		s, full := Capacity(in)
		v = map[string]any{"state": s, "full": full}
	case "offerRows":
		in, _ := model(a[0])
		v = OfferRows(in)
	case "waitingFor":
		in, _ := model(a[0])
		it := arg[Item](a[1])
		v = WaitingFor(in, &it, arg[int64](a[2]))
	case "place":
		in, _ := model(a[0])
		spec := arg[ItemSpec](a[1])
		id, why := Place(in, Work{Kind: spec.Kind, MemoryGB: spec.MemoryGB, Github: spec.Github, WholeMac: spec.WholeMac}, arg[int64](a[2]))
		v = map[string]any{"id": id, "why": why}
	case "reach":
		p, f := arg[Machine](a[0]), arg[Facts](a[1])
		v = Reach(&p, &f, arg[int64](a[2]))
	case "computedTransition":
		v = ComputedTransition(arg[string](a[0]), arg[string](a[1]), arg[string](a[2]))
	case "progressProblem":
		p := arg[JobProgress](a[0])
		v = ProgressProblem(&p)
	case "machineId":
		v = MachineID(arg[string](a[0]))
	case "personId":
		v = PersonID(arg[string](a[0]))
	case "headline":
		s := arg[StatusAnswer](a[0])
		v = HeadlineOf(&s)
	case "peerHeadline":
		p, f := arg[Machine](a[0]), arg[Facts](a[1])
		v = PeerHeadline(&p, &f, arg[int64](a[2]))
	case "peerOffers":
		if len(a) == 0 || string(a[0]) == "null" {
			v = PeerOffers(nil)
		} else {
			s := arg[StatusAnswer](a[0])
			v = PeerOffers(&s)
		}
	case "progressText":
		i := arg[StatusItem](a[0])
		v = ProgressText(&i)
	case "quitEnds":
		in, _ := model(a[0])
		v = QuitEnds(in)
	case "pairingGrant":
		o := arg[Offers](a[0])
		v = PairingGrant(o.Vm, o.Host, arg[string](a[1]))
	case "spaced":
		v = Spaced(arg[string](a[0]))
	case "unpairEnds":
		v = UnpairEnds(arg[string](a[0]))
	case "exportProblem":
		v = ExportProblem(arg[string](a[0]))
	case "stuckText":
		v = StuckText(arg[[]string](a[0]))
	case "reasonText":
		v = ReasonText(arg[string](a[0]), arg[string](a[1]), argOr(a, 2, ""))
	case "checkTables":
		v = CheckTables()
	case "say":
		var kv []any
		var slots Map[any]
		json.Unmarshal(a[1], &slots)
		for k, x := range slots.All() {
			kv = append(kv, k, x)
		}
		v = copy.Say(arg[string](a[0]), kv...)
	case "tables":
		v = tablesNow()
	default:
		return nil, nil, fmt.Errorf("no Go answer for %s", r.Fn)
	}
	out, err = json.Marshal(v)
	return out, m, err
}

func argOr[T any](a []json.RawMessage, i int, def T) T {
	if i >= len(a) || string(a[i]) == "null" {
		return def
	}
	return arg[T](a[i])
}

// tablesNow is what test/engine-trace.ts records of the tables, from the Go ones.
func tablesNow() any {
	type row struct {
		ID      string   `json:"id"`
		Dim     string   `json:"dim"`
		On      []string `json:"on"`
		From    []string `json:"from"`
		To      *string  `json:"to"`
		Reaches []string `json:"reaches"`
	}
	rows := make([]row, len(ROWS))
	for i, r := range ROWS {
		rows[i] = row{ID: r.ID, Dim: r.Dim, On: r.On, From: r.From, Reaches: r.Reaches}
		if r.ToFn == nil {
			rows[i].To = ptr(r.To)
		}
	}
	type inv struct {
		N     int    `json:"n"`
		Name  string `json:"name"`
		Timed bool   `json:"timed"`
	}
	invs := make([]inv, len(INVARIANTS))
	for i, x := range INVARIANTS {
		invs[i] = inv{x.N, x.Name, x.Timed}
	}
	return map[string]any{"rows": rows, "reach": REACH_TRANSITIONS, "capacity": CAPACITY_TRANSITIONS, "health": HEALTH_TRANSITIONS, "invariants": invs, "codes": CODES}
}

// differ says where two JSON values differ, or "". Members whose value is null, false, "" or {} count as missing
// (TypeScript leaves out what Go writes as its zero), numbers compare as numbers, and the order of a model's items,
// services, warm VMs and machines must match.
func differ(want, got json.RawMessage) string {
	var w, g any
	if len(want) > 0 {
		if err := json.Unmarshal(want, &w); err != nil {
			return "want: " + err.Error()
		}
	}
	if len(got) > 0 {
		if err := json.Unmarshal(got, &g); err != nil {
			return "got: " + err.Error()
		}
	}
	if d := diff("", norm(w), norm(g)); d != "" {
		return d
	}
	return order(want, got)
}

func norm(v any) any {
	switch x := v.(type) {
	case map[string]any:
		for k, e := range x {
			if n := norm(e); n == nil {
				delete(x, k)
			} else {
				x[k] = n
			}
		}
		if len(x) == 0 {
			return nil
		}
		return x
	case []any:
		for i, e := range x {
			x[i] = norm(e)
		}
		return x
	case bool:
		if !x {
			return nil
		}
	case string:
		if x == "" {
			return nil
		}
	}
	return v
}

func diff(at string, w, g any) string {
	switch x := w.(type) {
	case map[string]any:
		y, ok := g.(map[string]any)
		if !ok {
			return fmt.Sprintf("%s: want an object, got %s", at, clip(g))
		}
		keys := make([]string, 0, len(x)+len(y))
		for k := range x {
			keys = append(keys, k)
		}
		for k := range y {
			if _, ok := x[k]; !ok {
				keys = append(keys, k)
			}
		}
		slices.Sort(keys)
		for _, k := range keys {
			if d := diff(at+"."+k, x[k], y[k]); d != "" {
				return d
			}
		}
		return ""
	case []any:
		y, ok := g.([]any)
		if !ok {
			return fmt.Sprintf("%s: want %s, got %s", at, clip(w), clip(g))
		}
		if len(x) != len(y) {
			return fmt.Sprintf("%s: want %d entries %s, got %d %s", at, len(x), clip(w), len(y), clip(g))
		}
		for i := range x {
			if d := diff(fmt.Sprintf("%s[%d]", at, i), x[i], y[i]); d != "" {
				return d
			}
		}
		return ""
	case float64:
		if y, ok := g.(float64); ok && (x == y || (math.IsNaN(x) && math.IsNaN(y))) {
			return ""
		}
	default:
		if reflect.DeepEqual(w, g) {
			return ""
		}
	}
	return fmt.Sprintf("%s: want %s, got %s", at, clip(w), clip(g))
}

func clip(v any) string {
	b, _ := json.Marshal(v)
	s := string(b)
	if len(s) > 400 {
		s = s[:400] + "..."
	}
	return s
}

// order checks that a model's maps keep the same key order on both sides.
func order(want, got json.RawMessage) string {
	var w, g struct {
		Items, Services, Warm, Machines Map[json.RawMessage]
	}
	if json.Unmarshal(want, &w) != nil || json.Unmarshal(got, &g) != nil {
		return ""
	}
	for _, p := range []struct {
		name string
		a, b []string
	}{{"items", w.Items.Keys(), g.Items.Keys()}, {"services", w.Services.Keys(), g.Services.Keys()}, {"warm", w.Warm.Keys(), g.Warm.Keys()}, {"machines", w.Machines.Keys(), g.Machines.Keys()}} {
		if !slices.Equal(p.a, p.b) {
			return fmt.Sprintf("%s order: want %s, got %s", p.name, strings.Join(p.a, ","), strings.Join(p.b, ","))
		}
	}
	return ""
}
