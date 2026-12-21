package agent

import (
	"encoding/json"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// taskbox's own health, kept by the agent from its start (telemetry.ts): its memory and CPU, the menu app's memory,
// the jobs that ended and how long they took, the work here now and the paired Macs by reach. Names, units and
// attributes are OpenTelemetry's, so an OTLP exporter maps a snapshot one to one. Nothing is sent anywhere unless the
// person sets a collector (otlp.go).

// BucketsS are cicd.pipeline.run.duration's bucket edges, in seconds; the last bucket is over 24 h.
var BucketsS = []float64{60, 300, 900, 3600, 21600, 86400}

// Results are how a run ends, in OTel's words.
var Results = []string{"success", "failure", "cancellation", "timeout", "error"}

// Past these, the engine warns (check taskbox-memory) or the menu app does (check app-memory).
const (
	EngineWarnBytes = 250e6
	AppWarnBytes    = 200e6
	// StuckMs: a running job that wrote nothing and moved no step for this long of awake time is stuck.
	StuckMs = 60 * 60_000
)

// Histogram is one kind's durations: OTLP's explicit buckets, counts not running totals.
type Histogram struct {
	Count   int     `json:"count"`
	Sum     float64 `json:"sum"`
	Buckets []int   `json:"buckets"`
}

// AppNow is Taskbox.app as read now: its pid (from its watch's connection) and its own figures.
type AppNow struct {
	Pid       int
	Uptime    float64
	Footprint float64
}

// Snapshot is the health as read now; its JSON is TypeScript's.
type Snapshot struct {
	At      int64
	Start   int64
	Process struct {
		Pid    int
		Uptime float64
		Memory float64
		CPU    CPU
	}
	App *struct {
		At, Pid        int64
		Uptime, Memory float64
	}
	Active    map[string][3]int // by kind: pending, executing, finalizing
	Ended     *counts
	Durations map[string]*Histogram
	Errors    *counts
	Workers   struct{ Available, Busy, Offline int }
	Export    *ExportStatus
}

// counts is a counter by name, in the order each name first counted, as a JavaScript object keeps them.
type counts struct {
	order []string
	n     map[string]int
}

func (c *counts) add(k string) {
	if c.n == nil {
		c.n = map[string]int{}
	}
	if _, ok := c.n[k]; !ok {
		c.order = append(c.order, k)
	}
	c.n[k]++
}

func (c *counts) clone() *counts {
	return &counts{order: slices.Clone(c.order), n: func() map[string]int {
		m := map[string]int{}
		for k, v := range c.n {
			m[k] = v
		}
		return m
	}()}
}

func (c *counts) obj() js.Obj {
	o := js.Obj{}
	for _, k := range c.order {
		o = append(o, js.KV{K: k, V: c.n[k]})
	}
	return o
}

var runStates = []string{"pending", "executing", "finalizing"}

func (s *Snapshot) MarshalJSON() ([]byte, error) {
	proc := js.Obj{{K: "pid", V: s.Process.Pid}, {K: "uptime", V: s.Process.Uptime}, {K: "memory", V: s.Process.Memory}, {K: "cpu", V: s.Process.CPU}}
	o := js.Obj{{K: "at", V: s.At}, {K: "start", V: s.Start}, {K: "process", V: proc}}
	if s.App != nil {
		o = append(o, js.KV{K: "app", V: js.Obj{{K: "at", V: s.App.At}, {K: "pid", V: s.App.Pid}, {K: "uptime", V: s.App.Uptime}, {K: "memory", V: s.App.Memory}}})
	}
	active, durations := js.Obj{}, js.Obj{}
	for _, k := range engine.WORK_KINDS {
		if a, ok := s.Active[k]; ok {
			by := js.Obj{}
			for i, st := range runStates {
				by = append(by, js.KV{K: st, V: a[i]})
			}
			active = append(active, js.KV{K: k, V: by})
		}
		if h, ok := s.Durations[k]; ok {
			durations = append(durations, js.KV{K: k, V: h})
		}
	}
	jobs := js.Obj{{K: "active", V: active}, {K: "ended", V: s.Ended.obj()}, {K: "durations", V: durations}, {K: "errors", V: s.Errors.obj()}}
	o = append(o, js.KV{K: "jobs", V: jobs}, js.KV{K: "workers", V: js.Obj{{K: "available", V: s.Workers.Available}, {K: "busy", V: s.Workers.Busy}, {K: "offline", V: s.Workers.Offline}}})
	if s.Export != nil {
		o = append(o, js.KV{K: "export", V: s.Export})
	}
	return o.MarshalJSON()
}

// reasonWords are the reasons taskbox gives in words, kept as error.type; any other is OTel's _OTHER.
var (
	reasonWords = []string{"interrupted", "timed-out", "prestart", "disk", "memory", "lost: vm", "lost: runner", "lost: process", "lost: server", "lost: tunnel"}
	exitRe      = regexp.MustCompile(`^exit \d{1,3}$`)
	failedExit  = regexp.MustCompile(`^exit [1-9]\d{0,2}$`)
)

func errorType(reason string) string {
	word, _, _ := strings.Cut(reason, "; ")
	if slices.Contains(reasonWords, word) || exitRe.MatchString(word) {
		return word
	}
	return "_OTHER"
}

// ResultOf is how an item ended, in OTel's words, and its error.type when it failed.
func ResultOf(state, reason string) (result, errType string) {
	switch {
	case state == "cancelled":
		return "cancellation", ""
	case state == "done":
		if failedExit.MatchString(reason) {
			return "failure", reason
		}
		return "success", ""
	case reason == "timed-out":
		return "timeout", reason
	}
	return "error", errorType(reason)
}

// Recorder counts from this process's start; gauges are read from the model when asked.
type Recorder struct {
	Start     int64
	stats     func() ProcStats
	app       func() *AppNow
	ended     counts
	durations map[string]*Histogram
	errors    counts
}

func NewRecorder(start int64, stats func() ProcStats, app func() *AppNow) *Recorder {
	return &Recorder{Start: start, stats: stats, app: app, durations: map[string]*Histogram{}}
}

// End counts an item that reached a final state at now, once, as the agent applies the step that ended it.
func (r *Recorder) End(it *engine.Item, now int64) {
	if !engine.IsFinal(it.State) {
		return
	}
	result, e := ResultOf(it.State, it.Reason)
	r.ended.add(result)
	if e != "" {
		r.errors.add(e)
	}
	s := float64(max(0, now-it.QueuedAt)) / 1000
	h := r.durations[it.Kind]
	if h == nil {
		h = &Histogram{Buckets: make([]int, len(BucketsS)+1)}
		r.durations[it.Kind] = h
	}
	h.Count++
	h.Sum += s
	i := sort.SearchFloat64s(BucketsS, s) // the first edge >= s
	h.Buckets[i]++
}

// Snapshot reads the health now.
func (r *Recorder) Snapshot(m *engine.Model, now int64, pid int) *Snapshot {
	p := r.stats()
	s := &Snapshot{At: now, Start: r.Start, Active: map[string][3]int{}, Durations: map[string]*Histogram{}, Ended: r.ended.clone(), Errors: r.errors.clone()}
	s.Process.Pid, s.Process.Uptime, s.Process.Memory, s.Process.CPU = pid, p.Uptime, MemoryOf(p), p.CPU
	for it := range m.Items.Values() {
		st := slices.Index([]string{"waiting", "starting", "running", "ending"}, it.State)
		if st < 0 {
			continue
		}
		a := s.Active[it.Kind]
		a[[]int{0, 1, 1, 2}[st]]++
		s.Active[it.Kind] = a
	}
	for p := range m.Machines.Values() {
		reach := engine.Reach(p, &m.Facts, now)
		if reach == "" {
			continue
		}
		if (reach == "fresh" || reach == "stale") && p.Read != nil && !p.Read.Status.Stopped {
			if p.Read.Status.Capacity == "idle" {
				s.Workers.Available++
			} else {
				s.Workers.Busy++
			}
		} else {
			s.Workers.Offline++
		}
	}
	if a := r.app(); a != nil {
		s.App = &struct {
			At, Pid        int64
			Uptime, Memory float64
		}{now, int64(a.Pid), a.Uptime, a.Footprint}
	}
	for k, h := range r.durations {
		c := *h
		c.Buckets = slices.Clone(h.Buckets)
		s.Durations[k] = &c
	}
	return s
}

// MemoryHigh is which process is over its line: taskbox's own footprint, and Taskbox.app's while it is open.
func (r *Recorder) MemoryHigh() (eng, app bool) {
	a := r.app()
	return MemoryOf(r.stats()) > EngineWarnBytes, a != nil && a.Footprint > AppWarnBytes
}

// StuckJobs are the running jobs with no new output in their log and no step started or ended for StuckMs of this
// Mac's awake time. lastOutput: the log's time, 0 if it has none. A workspace is left out.
func StuckJobs(m *engine.Model, now int64, lastOutput func(id string) int64) []string {
	var out []string
	for it := range m.Items.Values() {
		if it.State != "running" || it.Shape != "job" {
			continue
		}
		last := it.Since
		if it.Progress != nil {
			for _, s := range it.Progress.Steps {
				last = max(last, int64(s.At))
				if s.End != nil {
					last = max(last, int64(*s.End))
				}
			}
		}
		if engine.AwakeSince(&m.Facts, last, now) < StuckMs {
			continue
		}
		last = max(last, lastOutput(it.ID))
		if engine.AwakeSince(&m.Facts, last, now) >= StuckMs {
			out = append(out, it.ID)
		}
	}
	sort.Strings(out)
	return out
}

// UnmarshalJSON reads what MarshalJSON writes: a paired Mac's about.
func (c *counts) UnmarshalJSON(b []byte) error {
	o, _ := orderedObject(b)
	c.order, c.n = nil, map[string]int{}
	for _, kv := range o {
		var n int
		json.Unmarshal(kv.V.(json.RawMessage), &n)
		c.order = append(c.order, kv.K)
		c.n[kv.K] = n
	}
	return nil
}

// UnmarshalJSON reads what MarshalJSON writes: a paired Mac's about.
func (s *Snapshot) UnmarshalJSON(b []byte) error {
	var w struct {
		At, Start int64
		Process   struct {
			Pid            int
			Uptime, Memory float64
			CPU            CPU
		}
		App *struct {
			At, Pid        int64
			Uptime, Memory float64
		}
		Jobs struct {
			Active    map[string]map[string]int
			Ended     counts
			Durations map[string]*Histogram
			Errors    counts
		}
		Workers struct{ Available, Busy, Offline int }
		Export  *ExportStatus
	}
	if err := json.Unmarshal(b, &w); err != nil {
		return err
	}
	*s = Snapshot{At: w.At, Start: w.Start, App: w.App, Ended: &w.Jobs.Ended, Durations: w.Jobs.Durations, Errors: &w.Jobs.Errors, Export: w.Export, Active: map[string][3]int{}}
	s.Process.Pid, s.Process.Uptime, s.Process.Memory, s.Process.CPU = w.Process.Pid, w.Process.Uptime, w.Process.Memory, w.Process.CPU
	s.Workers.Available, s.Workers.Busy, s.Workers.Offline = w.Workers.Available, w.Workers.Busy, w.Workers.Offline
	for k, by := range w.Jobs.Active {
		var a [3]int
		for i, st := range runStates {
			a[i] = by[st]
		}
		s.Active[k] = a
	}
	return nil
}
