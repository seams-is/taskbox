package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// OTLP export (otlp.ts, telemetry.md §7): taskbox's health and log, sent as OTLP/HTTP JSON to a collector the person
// set (settings.export, off by default), never anywhere else. No OTel dependency: the encoders are plain functions
// of a snapshot and the log's lines. 200 is taken, a partialSuccess too and never retried; only 408, 429, 502, 503
// and 504 are retried, after Retry-After when given, else an exponential backoff with jitter. 10 s for a whole
// batch, its retries and the waits between them included.

// ResourceInfo is who sent it: OTel's resource attributes.
type ResourceInfo struct {
	Version, Instance, Host, OS string
}

func nanos(ms float64) string { return strconv.FormatInt(int64(math.Round(ms)), 10) + "000000" }

func strKV(key, v string) js.Obj {
	return js.Obj{{K: "key", V: key}, {K: "value", V: js.Obj{{K: "stringValue", V: v}}}}
}

func attrsOf(kv ...string) []js.Obj {
	var out []js.Obj
	for i := 0; i+1 < len(kv); i += 2 {
		out = append(out, strKV(kv[i], kv[i+1]))
	}
	return out
}

var scope = js.Obj{{K: "name", V: "taskbox"}}

const cumulative = 2

func resourceOf(r ResourceInfo, name string, pid int64) js.Obj {
	return js.Obj{{K: "attributes", V: []js.Obj{strKV("service.name", name), strKV("service.version", r.Version), strKV("service.instance.id", r.Instance), strKV("host.name", r.Host), strKV("os.type", r.OS),
		{{K: "key", V: "process.pid"}, {K: "value", V: js.Obj{{K: "intValue", V: strconv.FormatInt(pid, 10)}}}}}}}
}

func point(t int64, v float64, start *int64, kv ...string) js.Obj {
	o := js.Obj{}
	if a := attrsOf(kv...); len(a) > 0 {
		o = append(o, js.KV{K: "attributes", V: a})
	}
	if start != nil {
		o = append(o, js.KV{K: "startTimeUnixNano", V: nanos(float64(*start))})
	}
	o = append(o, js.KV{K: "timeUnixNano", V: nanos(float64(t))})
	if v == math.Trunc(v) && !math.IsInf(v, 0) {
		return append(o, js.KV{K: "asInt", V: strconv.FormatFloat(v, 'f', -1, 64)})
	}
	return append(o, js.KV{K: "asDouble", V: v})
}

func gauge(name, unit string, pts []js.Obj) js.Obj {
	return js.Obj{{K: "name", V: name}, {K: "unit", V: unit}, {K: "gauge", V: js.Obj{{K: "dataPoints", V: pts}}}}
}

func counter(name, unit string, pts []js.Obj) js.Obj {
	return js.Obj{{K: "name", V: name}, {K: "unit", V: unit}, {K: "sum", V: js.Obj{{K: "aggregationTemporality", V: cumulative}, {K: "isMonotonic", V: true}, {K: "dataPoints", V: pts}}}}
}

// MetricsBody is a snapshot as one ExportMetricsServiceRequest (otlp.ts metricsBody).
func MetricsBody(s *Snapshot, r ResourceInfo) js.Obj {
	t := s.At
	var active, durations, errors []js.Obj
	for _, k := range []string{"macos", "linux", "host"} {
		if a, ok := s.Active[k]; ok {
			for i, st := range runStates {
				active = append(active, point(t, float64(a[i]), nil, "cicd.pipeline.name", k, "cicd.pipeline.run.state", st))
			}
		}
	}
	for _, k := range []string{"macos", "linux", "host"} {
		h, ok := s.Durations[k]
		if !ok {
			continue
		}
		var buckets []string
		for _, b := range h.Buckets {
			buckets = append(buckets, strconv.Itoa(b))
		}
		durations = append(durations, js.Obj{{K: "attributes", V: attrsOf("cicd.pipeline.name", k)}, {K: "startTimeUnixNano", V: nanos(float64(s.Start))}, {K: "timeUnixNano", V: nanos(float64(t))},
			{K: "count", V: strconv.Itoa(h.Count)}, {K: "sum", V: h.Sum}, {K: "bucketCounts", V: buckets}, {K: "explicitBounds", V: BucketsS}})
	}
	for _, k := range s.Errors.order {
		errors = append(errors, point(t, float64(s.Errors.n[k]), &s.Start, "error.type", k))
	}
	workers := []js.Obj{point(t, float64(s.Workers.Available), nil, "cicd.worker.state", "available"), point(t, float64(s.Workers.Busy), nil, "cicd.worker.state", "busy"), point(t, float64(s.Workers.Offline), nil, "cicd.worker.state", "offline")}
	p := s.Process
	eng := []js.Obj{
		gauge("process.memory.usage", "By", []js.Obj{point(t, math.Round(p.Memory), nil)}),
		counter("process.cpu.time", "s", []js.Obj{point(t, p.CPU.User, &s.Start, "cpu.mode", "user"), point(t, p.CPU.System, &s.Start, "cpu.mode", "system")}),
		gauge("process.uptime", "s", []js.Obj{point(t, p.Uptime, nil)}),
	}
	if len(active) > 0 {
		eng = append(eng, gauge("cicd.pipeline.run.active", "{run}", active))
	}
	if len(durations) > 0 {
		eng = append(eng, js.Obj{{K: "name", V: "cicd.pipeline.run.duration"}, {K: "unit", V: "s"}, {K: "histogram", V: js.Obj{{K: "aggregationTemporality", V: cumulative}, {K: "dataPoints", V: durations}}}})
	}
	if len(errors) > 0 {
		eng = append(eng, counter("cicd.pipeline.run.errors", "{error}", errors))
	}
	eng = append(eng, gauge("cicd.worker.count", "{worker}", workers))
	rms := []js.Obj{{{K: "resource", V: resourceOf(r, "taskbox", int64(p.Pid))}, {K: "scopeMetrics", V: []js.Obj{{{K: "scope", V: scope}, {K: "metrics", V: eng}}}}}}
	if a := s.App; a != nil {
		app := []js.Obj{gauge("process.memory.usage", "By", []js.Obj{point(a.At, math.Round(a.Memory), nil)}), gauge("process.uptime", "s", []js.Obj{point(a.At, a.Uptime, nil)})}
		rms = append(rms, js.Obj{{K: "resource", V: resourceOf(r, "taskbox-app", a.Pid)}, {K: "scopeMetrics", V: []js.Obj{{{K: "scope", V: scope}, {K: "metrics", V: app}}}}})
	}
	return js.Obj{{K: "resourceMetrics", V: rms}}
}

// LogLine is one line of agent.log, either form: a JSON line, or the text lines before them ("ISO msg").
type LogLine struct {
	Time  int64
	Level string
	Msg   string
	Attrs js.Obj
}

var textLineRe = regexp.MustCompile(`(?s)^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$`)

func parseISO(s string) (int64, bool) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return 0, false
	}
	return t.UnixMilli(), true
}

// ParseLogLine reads a line, or false: anything else is the rest of the line before it.
func ParseLogLine(line string) (LogLine, bool) {
	if strings.HasPrefix(line, "{") {
		if o, ok := orderedObject([]byte(line)); ok {
			var tm, msg string
			var level string
			var rest js.Obj
			for _, kv := range o {
				raw := kv.V.(json.RawMessage)
				switch kv.K {
				case "time":
					json.Unmarshal(raw, &tm)
				case "msg":
					if !isString(raw) {
						msg = "\x00"
					}
					json.Unmarshal(raw, &msg)
				case "level":
					json.Unmarshal(raw, &level)
				default:
					rest = append(rest, kv)
				}
			}
			if t, ok := parseISO(tm); ok && msg != "\x00" && hasKey(o, "msg") {
				if level != "info" && level != "warn" && level != "error" && level != "bug" {
					level = "info"
				}
				return LogLine{Time: t, Level: level, Msg: msg, Attrs: rest}, true
			}
		}
	}
	if m := textLineRe.FindStringSubmatch(line); m != nil {
		if t, ok := parseISO(m[1]); ok {
			return LogLine{Time: t, Level: "info", Msg: m[2]}, true
		}
	}
	return LogLine{}, false
}

func hasKey(o js.Obj, k string) bool {
	for _, kv := range o {
		if kv.K == k {
			return true
		}
	}
	return false
}

// orderedObject reads a JSON object keeping its keys in order, each value raw.
func orderedObject(b []byte) (js.Obj, bool) {
	d := json.NewDecoder(bytes.NewReader(b))
	t, err := d.Token()
	if err != nil || t != json.Delim('{') {
		return nil, false
	}
	var o js.Obj
	for d.More() {
		k, err := d.Token()
		if err != nil {
			return nil, false
		}
		var v json.RawMessage
		if d.Decode(&v) != nil {
			return nil, false
		}
		// A key given twice keeps its last value, in its first place, as JSON.parse does.
		key := k.(string)
		found := false
		for i := range o {
			if o[i].K == key {
				o[i].V, found = v, true
			}
		}
		if !found {
			o = append(o, js.KV{K: key, V: v})
		}
	}
	if _, err := d.Token(); err != nil {
		return nil, false
	}
	return o, true
}

// LogRecords are the whole lines of the log's text as records: a line that doesn't start one goes with the one before.
func LogRecords(text string) []LogLine {
	var out []LogLine
	for _, l := range strings.Split(text, "\n") {
		if l == "" {
			continue
		}
		if r, ok := ParseLogLine(l); ok {
			out = append(out, r)
		} else if len(out) > 0 {
			out[len(out)-1].Msg += "\n" + l
		}
	}
	return out
}

var severity = map[string]struct {
	n    int
	text string
}{"info": {9, "INFO"}, "warn": {13, "WARN"}, "error": {17, "ERROR"}, "bug": {17, "BUG"}}

func anyValue(raw json.RawMessage, clean func(string) string) js.Obj {
	var v any
	json.Unmarshal(raw, &v)
	switch x := v.(type) {
	case bool:
		return js.Obj{{K: "boolValue", V: x}}
	case float64:
		if x == math.Trunc(x) && math.Abs(x) <= 1<<53-1 {
			return js.Obj{{K: "intValue", V: strconv.FormatFloat(x, 'f', -1, 64)}}
		}
		return js.Obj{{K: "doubleValue", V: x}}
	case string:
		return js.Obj{{K: "stringValue", V: clean(x)}}
	}
	return js.Obj{{K: "stringValue", V: clean(string(raw))}}
}

// LogsBody is log lines as one ExportLogsServiceRequest: every body, key and value scrubbed as it leaves the Mac.
func LogsBody(lines []LogLine, r ResourceInfo, pid int, known []string) js.Obj {
	clean := func(t string) string { return Scrub(t, known) }
	var recs []js.Obj
	for _, l := range lines {
		sv := severity[l.Level]
		rec := js.Obj{{K: "timeUnixNano", V: nanos(float64(l.Time))}, {K: "severityNumber", V: sv.n}, {K: "severityText", V: sv.text}, {K: "body", V: js.Obj{{K: "stringValue", V: clean(l.Msg)}}}}
		if len(l.Attrs) > 0 {
			var as []js.Obj
			for _, kv := range l.Attrs {
				raw, _ := kv.V.(json.RawMessage)
				if raw == nil {
					raw = js.Marshal(kv.V)
				}
				as = append(as, js.Obj{{K: "key", V: clean(kv.K)}, {K: "value", V: anyValue(raw, clean)}})
			}
			rec = append(rec, js.KV{K: "attributes", V: as})
		}
		recs = append(recs, rec)
	}
	return js.Obj{{K: "resourceLogs", V: []js.Obj{{{K: "resource", V: resourceOf(r, "taskbox", int64(pid))}, {K: "scopeLogs", V: []js.Obj{{{K: "scope", V: scope}, {K: "logRecords", V: recs}}}}}}}}
}

// ExportStatus is the sender's last result, for taskbox about and the snapshot.
type ExportStatus struct {
	Endpoint string      `json:"endpoint"`
	Since    int64       `json:"since"`
	OK       int64       `json:"ok,omitempty"`
	Failed   *ExportFail `json:"failed,omitempty"`
	Failures int         `json:"failures"`
	Dropped  int         `json:"dropped"`
}

type ExportFail struct {
	At  int64  `json:"at"`
	Why string `json:"why"`
}

const (
	ExportEveryMs   = 60_000
	ExportTimeoutMs = 10_000
	BufferMax       = 64
	LogBatchMax     = 1000
	logReads        = 8
	backoffMs       = 1000
	backoffMaxMs    = 5 * 60_000
	retryAfterMaxMs = 15 * 60_000
	answerMax       = 64 * 1024
	whyMax          = 200
)

var retryable = map[int]bool{408: true, 429: true, 502: true, 503: true, 504: true}

// PostResult is a collector's answer: its HTTP status and Retry-After, and at most answerMax bytes of its body; or
// Err, when it couldn't be reached.
type PostResult struct {
	Status     int
	RetryAfter string
	Body       string
	Err        string
}

// PostFetch posts body to url as JSON: started holding the loop, its answer comes later.
type PostFetch func(url, body string, timeoutMs int64) *Future[PostResult]

// HTTPFetch is PostFetch over Go's own HTTP client, off the loop.
func HTTPFetch(l *Loop) PostFetch {
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: &http.Transport{Proxy: nil}}
	return func(url, body string, timeoutMs int64) *Future[PostResult] {
		f := NewFuture[PostResult](l)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, "POST", url, strings.NewReader(body))
			if err != nil {
				f.Resolve(PostResult{Err: err.Error()})
				return
			}
			req.Header.Set("Content-Type", "application/json")
			res, err := client.Do(req)
			if err != nil {
				f.Resolve(PostResult{Err: err.Error()})
				return
			}
			defer res.Body.Close()
			if res.StatusCode >= 300 && res.StatusCode < 400 {
				f.Resolve(PostResult{Err: "unexpected redirect"})
				return
			}
			b, _ := io.ReadAll(io.LimitReader(res.Body, answerMax))
			f.Resolve(PostResult{Status: res.StatusCode, RetryAfter: res.Header.Get("Retry-After"), Body: string(b)})
		}()
		return f
	}
}

// ExporterDeps is what the exporter reads: the setting (read at each tick: "" is off), the snapshot, who it is, the
// log, and the live secrets scrub cuts out.
type ExporterDeps struct {
	Loop     *Loop
	Clock    Clock
	Endpoint func() string
	Snapshot func() *Snapshot
	Resource func() ResourceInfo
	LogFile  string
	Known    func() []string
	Fetch    PostFetch
	Random   func() float64
}

type batch struct{ path, body string }

// Exporter sends, once a minute while an endpoint is set, the snapshot as metrics and the log's new lines, from a
// bounded buffer, in order. It runs beside the agent's turns and never holds one.
type Exporter struct {
	d         ExporterDeps
	Status    *ExportStatus
	queue     []batch
	offset    int64
	sending   bool
	notBefore int64
	tries     int
	startEnd  *int64
}

func NewExporter(d ExporterDeps) *Exporter { return &Exporter{d: d} }

// SignalURL is {endpoint}/v1/metrics: the base URL with one slash, then the signal's path.
func SignalURL(endpoint, path string) string { return strings.TrimRight(endpoint, "/") + "/" + path }

// Start runs the export on every (the agent's ticker).
func (x *Exporter) Start(every func(ms int64, f func()) func()) func() {
	end := ReadLog(x.d.LogFile, LogWant{Lines: ptrTo(0)}, nil).End
	x.startEnd = &end
	return every(ExportEveryMs, func() {
		x.d.Loop.Go(func() {
			defer func() {
				if r := recover(); r != nil {
					x.failed(copy.Say("export.bug", "why", toString(r)))
				}
			}()
			x.Tick()
		})
	})
}

func (x *Exporter) now() int64 { return x.d.Clock.Now() }

// Tick: off, nothing kept; turned on, or to another collector, started again from the log's end now (on at this
// process's start: from the log's end then).
func (x *Exporter) Tick() {
	first := x.startEnd
	x.startEnd = nil
	ep := x.d.Endpoint()
	if ep == "" {
		x.Status, x.queue = nil, nil
		return
	}
	if x.Status == nil || x.Status.Endpoint != ep {
		x.Status = &ExportStatus{Endpoint: ep, Since: x.now()}
		x.queue = nil
		if first != nil {
			x.offset = *first
		} else {
			x.offset = ReadLog(x.d.LogFile, LogWant{Lines: ptrTo(0)}, nil).End
		}
		x.notBefore, x.tries = 0, 0
	}
	x.collect()
	x.drain(ep)
}

func (x *Exporter) push(b batch) {
	x.queue = append(x.queue, b)
	for len(x.queue) > BufferMax {
		x.queue = x.queue[1:]
		x.Status.Dropped++
	}
}

func (x *Exporter) collect() {
	r := x.d.Resource()
	s := x.d.Snapshot()
	x.push(batch{"v1/metrics", string(js.Marshal(MetricsBody(s, r)))})
	var lines []LogLine
	for range logReads {
		got := ReadLog(x.d.LogFile, LogWant{Offset: &x.offset}, nil)
		x.offset = got.End
		if got.Text == "" {
			break
		}
		lines = append(lines, LogRecords(got.Text)...)
	}
	for len(lines) > 0 {
		n := min(len(lines), LogBatchMax)
		x.push(batch{"v1/logs", string(js.Marshal(LogsBody(lines[:n], r, s.Process.Pid, x.d.Known())))})
		lines = lines[n:]
	}
}

func (x *Exporter) drain(ep string) {
	if x.sending || x.now() < x.notBefore {
		return
	}
	x.sending = true
	defer func() { x.sending = false }()
	for len(x.queue) > 0 && x.d.Endpoint() == ep && x.Status != nil && x.Status.Endpoint == ep {
		if !x.send(ep, x.queue[0]) {
			return
		}
		x.queue = x.queue[1:]
	}
}

func (x *Exporter) backoff() int64 {
	ms := math.Min(backoffMaxMs, backoffMs*math.Pow(2, float64(x.tries)))
	x.tries++
	r := x.d.Random
	if r == nil {
		r = rand.Float64
	}
	return int64(math.Round(ms * (0.5 + r()/2)))
}

func (x *Exporter) failed(why string) {
	if x.Status == nil {
		return
	}
	x.Status.Failures++
	x.Status.Failed = &ExportFail{At: x.now(), Why: js.Slice(Scrub(why, x.d.Known()), whyMax)}
}

// send is one batch, retried within ExportTimeoutMs: true when done with it (taken, partly taken, or refused for
// good); false to try again later, not before notBefore.
func (x *Exporter) send(ep string, b batch) bool {
	deadline := x.now() + ExportTimeoutMs
	url := SignalURL(ep, b.path)
	for {
		left := max(1, deadline-x.now())
		res, ok := Within(x.d.Loop, x.d.Clock, x.d.Fetch(url, b.body, left), left)
		var wait int64
		var why string
		aborted := !ok
		switch {
		case !ok:
			why = copy.Say("export.timeout", "url", url, "secs", ExportTimeoutMs/1000)
			wait = x.backoff()
		case res.Err != "":
			why = copy.Say("export.unreached", "url", url, "why", res.Err)
			wait = x.backoff()
		case res.Status >= 200 && res.Status < 300:
			x.tries = 0
			if x.Status != nil {
				x.Status.OK = x.now()
			}
			if partial := partialOf(res.Body); partial != "" {
				x.failed(copy.Say("export.partial", "url", url, "why", partial))
			}
			return true
		default:
			why = copy.Say("export.http", "url", url, "code", res.Status, "why", messageOf(res.Body))
			if !retryable[res.Status] {
				x.failed(copy.Say("export.refused", "why", why))
				return true
			}
			if w, ok := RetryAfter(res.RetryAfter, x.now()); ok {
				wait = w
			} else {
				wait = x.backoff()
			}
		}
		if x.now()+wait < deadline && !aborted {
			f, _ := Sleep(x.d.Loop, x.d.Clock, wait)
			f.Wait()
			continue
		}
		x.notBefore = x.now() + wait
		x.failed(copy.Say("export.later", "why", why, "secs", int64(math.Ceil(float64(wait)/1000))))
		return false
	}
}

func jsonObject(t string) map[string]json.RawMessage {
	var o map[string]json.RawMessage
	if json.Unmarshal([]byte(t), &o) != nil {
		return nil
	}
	return o
}

var spaces = regexp.MustCompile(`\s+`)

func oneLine(t string) string {
	return js.Slice(strings.TrimSpace(spaces.ReplaceAllString(t, " ")), whyMax)
}

func partialOf(answer string) string {
	var p map[string]json.RawMessage
	if json.Unmarshal(jsonObject(answer)["partialSuccess"], &p) != nil || p == nil {
		return ""
	}
	n := 0.0
	for _, k := range []string{"rejectedDataPoints", "rejectedLogRecords"} {
		if r, ok := p[k]; ok && string(r) != "null" {
			var s string
			if json.Unmarshal(r, &n) != nil && json.Unmarshal(r, &s) == nil {
				n, _ = strconv.ParseFloat(s, 64)
			}
			break
		}
	}
	msg := ""
	if isString(p["errorMessage"]) {
		json.Unmarshal(p["errorMessage"], &msg)
		msg = oneLine(msg)
	}
	if n == 0 && msg == "" {
		return ""
	}
	if msg == "" {
		msg = "-"
	}
	return copy.Say("export.rejected", "n", n, "why", msg)
}

func messageOf(answer string) string {
	if m := jsonObject(answer)["message"]; isString(m) {
		var s string
		json.Unmarshal(m, &s)
		return oneLine(s)
	}
	if s := oneLine(answer); s != "" {
		return s
	}
	return "-"
}

var digitsRe = regexp.MustCompile(`^\d+$`)

// RetryAfter reads Retry-After: seconds, or an HTTP date; capped, so a collector can't stop export for long.
func RetryAfter(h string, now int64) (int64, bool) {
	t := strings.TrimSpace(h)
	if t == "" {
		return 0, false
	}
	var ms float64
	if digitsRe.MatchString(t) {
		n, _ := strconv.ParseFloat(t, 64)
		ms = n * 1000
	} else if d, err := http.ParseTime(t); err == nil {
		ms = float64(d.UnixMilli() - now)
	} else {
		return 0, false
	}
	return int64(math.Min(retryAfterMaxMs, math.Max(0, ms))), true
}

func ptrTo[T any](v T) *T { return &v }

func toString(v any) string {
	if e, ok := v.(error); ok {
		return e.Error()
	}
	if s, ok := v.(string); ok {
		return s
	}
	return strings.TrimSpace(strings.ReplaceAll(string(js.Marshal(v)), "\n", " "))
}
