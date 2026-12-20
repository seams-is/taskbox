package cli

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"math"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

type jobRowT = engine.StatusItem

func saidOf(i jobRowT) string {
	if p := engine.ProgressText(&i); p != "" {
		return p
	}
	return i.Reason
}

func privately(i jobRowT) string {
	if i.Private {
		return " " + say("cli.job.private")
	}
	return ""
}

func jobRow(i jobRowT) string {
	s := say("cli.job-row", "id", js.PadEnd(i.ID, 20), "state", js.PadEnd(i.State, 10), "kind", js.PadEnd(i.Kind, 6), "from", i.From) + privately(i)
	if w := saidOf(i); w != "" {
		s += ": " + w
	}
	return s
}

// jobSide is what a job command reads: the Mac it names, and that Mac's jobs, with the older ones a page at a time.
type jobSide struct {
	v           Reply
	on, mid     string
	ws          []string
	items       []jobRowT
	here        string
	onText      string
	c           *ctx
	names       map[string]string
}

type olderPage struct {
	items []jobRowT
	next  json.RawMessage
	why   string
}

func (j *jobSide) named(list []jobRowT) []jobRowT {
	out := make([]jobRowT, len(list))
	for i, x := range list {
		if n, ok := j.names[x.From]; ok {
			x.From = n
		}
		out[i] = x
	}
	return out
}

// older reads jobs that finished more than a day ago, which aren't in status: the items op, a page at a time.
func (j *jobSide) older(q ...js.KV) olderPage {
	r := j.c.io.Call(append(append(js.Obj{{K: "op", V: "items"}}, q...), onKV(j.on)...))
	if !r.ok() {
		return olderPage{why: whyOf(r)}
	}
	var items []jobRowT
	if raw, ok := r.M["items"]; ok && len(raw) > 0 && raw[0] == '[' {
		json.Unmarshal(raw, &items)
	}
	p := olderPage{items: j.named(items)}
	if r.Truthy("next") {
		p.next = r.M["next"]
	}
	return p
}

func sideOf(c *ctx) *jobSide {
	m := c.macOf(c.rest)
	j := &jobSide{v: m.v, on: m.on, mid: m.mid, ws: m.ws, c: c}
	m.v.Decode("names", &j.names)
	var items []jobRowT
	if m.mid != "" {
		var peer map[string][]jobRowT
		m.v.Decode("peerItems", &peer)
		items = peer[m.mid]
	} else {
		m.v.Decode("items", &items)
	}
	j.items = j.named(items)
	j.here = orName(m.on, m.v)
	if m.on != "" {
		j.onText = " " + m.on
	}
	return j
}

func jobList(c *ctx) int {
	j := sideOf(c)
	if c.flags.Truthy("all") {
		n := 0
		var before json.RawMessage
		for {
			var q []js.KV
			if before != nil {
				q = []js.KV{{K: "before", V: before}}
			}
			r := j.older(q...)
			if r.why != "" {
				return c.fail(r.why)
			}
			for _, i := range r.items {
				c.io.Out(jobRow(i))
				n++
			}
			if r.next == nil {
				break
			}
			before = r.next
		}
		if n == 0 {
			c.io.Out(say("cli.job.nothing", "mac", j.here))
		}
		return 0
	}
	if len(j.items) == 0 {
		c.io.Out(say("cli.job.nothing", "mac", j.here))
	}
	for _, i := range j.items {
		c.io.Out(jobRow(i))
	}
	var left float64
	if j.mid != "" {
		var older map[string]float64
		j.v.Decode("peerOlder", &older)
		left = older[j.mid]
	} else {
		left, _ = j.v.Num("older")
	}
	if left != 0 && !math.IsNaN(left) {
		c.io.Out(say("cli.job.older", "n", left, "on", j.onText))
	}
	return 0
}

// jobNamed is the job a command names, from the Mac's open and last day's jobs, else asked for by id; or why it
// can't be read (unread: it can't be asked now, so it is waited for).
type jobNamedT struct {
	i                  jobRowT
	id, on, here, onTx string
	why                string
	unread             bool
}

func jobNamed(c *ctx, sub string) jobNamedT {
	j := sideOf(c)
	id := ""
	if len(j.ws) > 0 {
		id = j.ws[0]
	}
	if id == "" {
		return jobNamedT{why: say("cli.job.usage-id", "sub", sub)}
	}
	var found *jobRowT
	for k := range j.items {
		if j.items[k].ID == id {
			found = &j.items[k]
			break
		}
	}
	if found == nil {
		r := j.older(js.KV{K: "id", V: id})
		if r.why != "" {
			return jobNamedT{why: r.why, unread: true, id: id, on: j.on}
		}
		for k := range r.items {
			if r.items[k].ID == id {
				found = &r.items[k]
				break
			}
		}
	}
	if found == nil {
		return jobNamedT{why: say("cli.job.not-found", "id", id, "mac", j.here, "on", j.onText)}
	}
	return jobNamedT{i: *found, id: id, on: j.on, here: j.here, onTx: j.onText}
}

// end is past any log's end: a log read that brings none of its text, only where the job stands and its checklist.
const end = 9007199254740991 // Number.MAX_SAFE_INTEGER

func jobShow(c *ctx) int {
	j := jobNamed(c, "show")
	if j.why != "" {
		return c.fail(j.why)
	}
	i := j.i
	// The checklist comes with its log, which only the Mac that sent it and the Mac that ran it may read. end: none
	// of the log's text, only where it stands.
	r := c.io.Call(append(js.Obj{{K: "op", V: "logs"}, {K: "id", V: j.id}, {K: "offset", V: end}}, onKV(j.on)...))
	var p *engine.JobProgress
	if r.ok() {
		if raw, ok := r.M["progress"]; ok && len(raw) > 0 && raw[0] == '{' {
			var x engine.JobProgress
			if json.Unmarshal(raw, &x) == nil {
				p = &x
			}
		}
	}
	t := ""
	if p != nil && len(p.Steps) > 0 && p.Steps[0].At != 0 && i.State != "done" && i.State != "failed" && i.State != "cancelled" {
		t = " " + say("cli.job.for", "time", took(float64(c.now())-p.Steps[0].At))
	}
	// A final reason taskbox gave as a word is said in full here, with what to do (job list keeps the word).
	why := saidOf(i)
	if engine.IsFinal(i.State) && i.Reason != "" {
		why = engine.ReasonText(i.Reason, j.here, j.on)
	}
	said := ""
	if why != "" {
		said = ": " + why
	}
	c.io.Out(say("cli.job.line", "id", j.id, "mac", j.here, "state", i.State, "time", t, "kind", i.Kind, "from", i.From, "private", privately(i), "said", said))
	// Private, and this isn't the Mac that sent it: the Mac that ran it says why there's no checklist.
	if !r.ok() && i.Private {
		c.io.Out(indent(whyOf(r)))
	}
	if p == nil || len(p.Steps) == 0 {
		return 0
	}
	for _, l := range checklist(*p, c.now()) {
		c.io.Out(indent(l))
	}
	verb := say("cli.job.follows")
	if r.Is("final") {
		verb = say("cli.job.prints")
	}
	c.io.Out(indent(say("cli.job.steps-note", "id", j.id, "on", j.onTx, "verb", verb)))
	return 0
}

// jobWait: no log, only where the job stands, held by the agent until it moves; then how it ended, and the exit
// status taskbox run would have given. A Mac that can't be asked now is waited for, as job logs does.
func jobWait(c *ctx) int {
	j := jobNamed(c, "wait")
	if j.why != "" && !j.unread {
		return c.fail(j.why)
	}
	e, ok := follow(c.io, j.id, j.on, followOpts{from: end, sub: "wait"})
	return exitOf(e, ok)
}

type ended struct{ state, reason string }

var exitRe = regexp.MustCompile(`^exit (\d+)$`)

// exitOf is how taskbox run exits for a job that ended so (ok false: it couldn't be followed): the job's own
// status once done, else 1.
func exitOf(e ended, ok bool) int {
	if !ok || e.state != "done" {
		return 1
	}
	if m := exitRe.FindStringSubmatch(e.reason); m != nil {
		n, _ := strconv.ParseFloat(m[1], 64)
		return int(n)
	}
	return 0
}

// jobWith: job logs, outputs, cancel and end name a job first.
func jobWith(c *ctx, sub string) int {
	j := sideOf(c)
	id := ""
	if len(j.ws) > 0 {
		id = j.ws[0]
	}
	if id == "" {
		return c.fail(say("cli.job.usage-id", "sub", sub))
	}
	switch sub {
	case "logs":
		if _, ok := follow(c.io, id, j.on, followOpts{}); ok {
			return 0
		}
		return 1
	case "outputs":
		if len(j.ws) < 2 || j.ws[1] == "" {
			return c.fail(say("cli.job.usage-outputs", "id", id, "on", j.onText))
		}
		if outputs(c.io, id, j.ws[1], j.on, c.flags.True("force")) {
			return 0
		}
		return 1
	}
	what := say("cli.job.cancelling", "id", id)
	if sub == "end" {
		what = say("cli.job.ending", "id", id)
	}
	return c.answer(c.send(js.Obj{{K: "type", V: sub}, {K: "id", V: id}}, j.on), what)
}

func randomHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// execMs: how long taskbox exec waits, approval included, before it cancels the command.
const (
	execMs   = 10 * 60_000
	timedOut = 124 // as timeout(1) exits
)

// execCmd runs the command as a host job with no code and no outputs, followed to its end. It exits as the
// command did; past --timeout it is cancelled there and this exits 124.
func execCmd(c *ctx, on string) int {
	io := c.io
	jsonOut := c.flags.Truthy("json")
	fail := func(why string) int {
		if jsonOut {
			io.Out(string(js.Marshal(js.Obj{{K: "ok", V: false}, {K: "why", V: why}})))
		} else {
			io.Out(why)
		}
		return 1
	}
	if len(c.command) == 0 {
		return fail(say("cli.exec.usage"))
	}
	limit := float64(execMs)
	if c.flags.Has("timeout") {
		limit = 0
		if s, ok := c.flags.Str("timeout"); ok {
			limit, _ = durationOf(s)
		}
	}
	if limit == 0 {
		t := ""
		if !c.flags.True("timeout") {
			t = c.flags.text("timeout")
		}
		return fail(say("cli.exec.bad-timeout", "timeout", t))
	}
	id := "task_" + randomHex(16)
	whereText := on
	if whereText == "" {
		whereText = say("cli.this-mac")
	}
	item := js.Obj{{K: "id", V: id}, {K: "kind", V: "host"}, {K: "memoryGB", V: 0}, {K: "shape", V: "job"}}
	r := c.send(js.Obj{{K: "type", V: "submit"}, {K: "item", V: item}}, on, js.KV{K: "payload", V: js.Obj{{K: "command", V: c.command}, {K: "maxMinutes", V: limit / 60_000}}})
	if !r.ok() {
		return fail(say("cli.exec.not-taken", "where", whereText, "why", whyOf(r)))
	}
	t0 := c.now()
	// The command's stdout here on stdout, its stderr on stderr, and taskbox's words around it on stderr too.
	var stdout, stderr, notes []string
	errf := io.Err
	if errf == nil {
		errf = io.Out
	}
	fio := io
	note := errf
	if jsonOut {
		fio.Out = func(l string) { stdout = append(stdout, l) }
		fio.Err = func(l string) { stderr = append(stderr, l) }
		note = func(l string) { notes = append(notes, l) }
	}
	over := func() bool { return float64(c.now()-t0) > limit }
	e, ok := follow(fio, id, on, followOpts{over: over, streams: true, note: note})
	if !ok {
		if jsonOut {
			return fail(strings.Join(notes, "\n"))
		}
		return 1
	}
	var code int
	state, reason := e.state, e.reason
	if e.state == "timeout" {
		cr := c.send(js.Obj{{K: "type", V: "cancel"}, {K: "id", V: id}}, on)
		state = "cancelled"
		t := "10m"
		if s, ok := c.flags.Str("timeout"); ok {
			t = s
		}
		reason = say("cli.exec.ran-past", "timeout", t)
		if !cr.ok() {
			reason += say("cli.exec.cancel-failed", "why", whyOf(cr))
		}
		if !jsonOut {
			cancelled := ""
			if cr.ok() {
				cancelled = say("cli.exec.and-cancelled")
			}
			errf(say("cli.exec.cancelled", "id", id, "reason", reason, "cancelled", cancelled))
		}
		code = timedOut
	} else {
		code = exitOf(e, true)
	}
	if jsonOut {
		o := js.Obj{{K: "ok", V: true}, {K: "mac", V: whereText}, {K: "id", V: id}, {K: "state", V: state}}
		if reason != "" {
			o = append(o, js.KV{K: "reason", V: reason})
		}
		o = append(o, js.KV{K: "exit", V: code}, js.KV{K: "stdout", V: strings.Join(stdout, "\n")}, js.KV{K: "stderr", V: strings.Join(stderr, "\n")})
		io.Out(string(js.Marshal(o)))
	}
	return code
}

// defaultMemoryGB is the memory a job gets when it names none: a Linux VM, a macOS VM, the box itself.
var defaultMemoryGB = map[string]float64{"linux": 4, "macos": 8, "host": 0}

// runJob: the code goes first (its bytes, streamed), then the item; then it follows the log to the end, brings
// the outputs back, and exits as the job did. --detach: taskbox's words go to stderr, and stdout is the job's id.
func runJob(c *ctx) int {
	f := c.flags
	io := c.io
	if f.Truthy("detach") {
		if io.Err != nil {
			io.Out = io.Err
		}
	}
	fail := func(why string) int { io.Out(why); return 1 }
	whole := f.True("whole-mac")
	workspace := whole || f.True("workspace")
	kind := ""
	if f.Has("kind") {
		kind = f.text("kind")
	} else if whole {
		kind = "host"
	}
	if kind != "macos" && kind != "linux" && kind != "host" {
		return fail(say("cli.run.kind"))
	}
	if whole && kind != "host" {
		return fail(say("cli.run.whole-kind"))
	}
	memoryGB := defaultMemoryGB[kind]
	if f.Has("memory") {
		if f.True("memory") {
			memoryGB = 1
		} else {
			memoryGB = js.Number(f.text("memory"))
		}
	}
	if math.IsNaN(memoryGB) || math.IsInf(memoryGB, 0) || memoryGB < 0 {
		return fail(say("cli.run.memory"))
	}
	if kind != "host" && memoryGB < engine.VM_MEMORY_MIN_GB {
		return fail(say("bounds.vm-memory", "min", engine.VM_MEMORY_MIN_GB))
	}
	if !workspace && len(c.command) == 0 {
		return fail(say("cli.run.command"))
	}
	if whole && len(c.command) > 0 {
		return fail(say("whole.no-command"))
	}
	image := ""
	if kind != "host" {
		if s, ok := f.Str("image"); ok {
			image = s
		} else {
			image = defaultImages[kind]
		}
		if bad := imageProblem(image); bad != "" {
			return fail(say("cli.run.image", "image", image, "why", bad))
		}
	}
	outDir, outSet := f.Str("out")
	if f.Has("out") && (!outSet || outDir == "") {
		return fail(say("cli.run.out"))
	}
	if outDir != "" && (workspace || f.Truthy("detach")) {
		return fail(say("cli.run.out-detach"))
	}
	priv := f.True("private")
	// A private job's id is random: a name chosen for it could say what it is about.
	if priv && f.Has("id") {
		return fail(say("cli.run.private-id"))
	}
	id := "task_" + randomHex(16)
	if s, ok := f.Str("id"); ok {
		id = s
	}
	shape := "job"
	if workspace {
		shape = "workspace"
	}
	item := js.Obj{{K: "id", V: id}, {K: "kind", V: kind}, {K: "memoryGB", V: memoryGB}, {K: "shape", V: shape}}
	if whole {
		item = append(item, js.KV{K: "wholeMac", V: true})
	}
	if f.Truthy("no-secrets") {
		item = append(item, js.KV{K: "noSecrets", V: true})
	}
	if priv {
		item = append(item, js.KV{K: "private", V: true})
	}
	// No --on: here if it can start here now, else the paired Mac with the most room (place), said before the code goes.
	on, _ := f.Str("on")
	whereText := on
	if !f.Has("on") || f.True("on") {
		on, whereText = "", say("cli.this-mac")
	}
	if !f.Has("on") {
		p := io.Call(js.Obj{{K: "op", V: "place"}, {K: "spec", V: item}})
		if pid, isStr := p.Str("id"); p.ok() && isStr && pid != c.view().String("id") {
			on = pid
			whereText = p.String("name")
			io.Out(say("cli.run.placed-on", "where", whereText, "why", p.String("why")))
		}
	}

	var source js.Obj
	src, srcSet := f.Str("source")
	if srcSet || !workspace {
		var pk *Packed
		why := ""
		if io.Pack != nil {
			var dir *string
			if srcSet {
				dir = &src
			}
			pk, why = io.Pack(dir)
		}
		if why != "" {
			return fail(why)
		}
		if pk == nil {
			io.Out(say("cli.run.no-code"))
		} else {
			code := func() int {
				defer pk.Drop()
				io.Out(say("cli.run.sending", "what", pk.What, "where", whereText))
				u := io.Upload(append(js.Obj{{K: "op", V: "upload"}, {K: "size", V: pk.Size}, {K: "sha256", V: pk.Sha256}}, onKV(on)...), pk.File)
				if !u.ok() {
					return fail(say("cli.run.not-reached", "where", whereText, "why", whyOf(u)))
				}
				return -1
			}()
			if code >= 0 {
				return code
			}
			source = js.Obj{{K: "size", V: pk.Size}, {K: "sha256", V: pk.Sha256}}
			if pk.Commit != "" {
				source = append(source, js.KV{K: "commit", V: pk.Commit})
			}
		}
	}
	payload := js.Obj{{K: "command", V: commandList(c.command)}}
	if image != "" {
		payload = append(payload, js.KV{K: "image", V: image})
	}
	if source != nil {
		payload = append(payload, js.KV{K: "source", V: source})
	}
	if !workspace {
		payload = append(payload, js.KV{K: "outputs", V: []string{outDirName}})
	}
	r := c.send(js.Obj{{K: "type", V: "submit"}, {K: "item", V: item}}, on, js.KV{K: "payload", V: payload})
	if !r.ok() {
		return fail(whyOf(r))
	}
	later := ""
	if on != "" {
		later = " " + whereText
	}
	placed := say("cli.run.placed", "id", id, "where", whereText)
	if priv {
		placed += say("cli.run.placed-private")
	}
	io.Out(placed + ".")
	if workspace {
		// The address taskbox reached it on: a bare name may resolve to another tailnet node.
		at := ""
		if s, ok := r.Str("address"); on != "" && ok {
			at = s
		}
		if whole {
			how := ""
			switch {
			case at != "":
				how = say("cli.run.whole-at", "at", at)
			case on != "":
				how = say("cli.run.whole-remote")
			}
			io.Out(say("cli.run.whole-yours", "where", whereText, "how", how))
		}
		io.Out(say("cli.run.workspace-next", "id", id, "later", later))
		return 0
	}
	if f.Truthy("detach") {
		io.Out(say("cli.run.detached", "id", id, "later", later))
		c.io.Out(id)
		return 0
	}
	e, ok := follow(io, id, on, followOpts{})
	if !ok {
		return 1
	}
	if outDir != "" && !outputs(io, id, outDir, on, f.True("force")) {
		return 1
	}
	return exitOf(e, true)
}

// commandList is a command as JSON: [] for none, never null.
func commandList(cmd []string) []string {
	if cmd == nil {
		return []string{}
	}
	return cmd
}

const outDirName = "out" // OUT_DIR: the folder whose contents come back as the job's outputs

// A paired Mac that didn't answer (unreached: nothing came back from it) is asked again, at 1, 2, 5, then every
// 15 s: its work runs on there whatever this Mac sees. Once it has been gone followQuietMs this says so, once, and
// when it answers again, that too. After followLostMs gone it gives up, saying what to do (lost: true).
const (
	followQuietMs = 5_000
	followLostMs  = 15 * 60_000
)

var againMs = []int64{1_000, 2_000, 5_000, 15_000}

func patiently(io Io, req js.Obj, on, id string, note func(string), over func() bool, sub string) Reply {
	var gone int64
	goneSet := false
	said := false
	for n := 0; ; n++ {
		asked := io.Now()
		r := io.Call(req)
		if on == "" || r.ok() || !r.Is("unreached") || (over != nil && over()) {
			if said && r.ok() {
				note(say("cli.follow.back", "on", on, "id", id))
			}
			return r
		}
		if !goneSet {
			gone, goneSet = asked, true
		}
		if io.Now()-gone >= followLostMs {
			return ReplyFrom(js.Obj{{K: "ok", V: false}, {K: "lost", V: true}, {K: "why", V: say("cli.follow.lost", "on", on, "id", id, "sub", sub, "time", took(float64(io.Now()-gone)))}})
		}
		if !said && io.Now()-gone >= followQuietMs {
			note(say("cli.follow.reconnecting", "on", on, "id", id))
			said = true
		}
		io.Sleep(againMs[min(n, len(againMs)-1)])
	}
}

type followOpts struct {
	over    func() bool
	streams bool
	note    func(string)
	from    int64
	sub     string
}

const (
	errMark  = "\u0002" // a stderr line in a job's log (work/folder.ts ERR)
	noteMark = "\u0003" // taskbox's own words in it (NOTE)
)

// follow follows an item's log until it ends: its final state and reason; ok false when it can't be read. A read
// that didn't reach the Mac is tried again (patiently) from the same offset, so no line comes twice.
func follow(io Io, id, on string, o followOpts) (ended, bool) {
	offset := o.from
	sub := o.sub
	if sub == "" {
		sub = "logs"
	}
	said := ""
	note := o.note
	if note == nil {
		note = io.Out
	}
	errf := io.Err
	if errf == nil {
		errf = io.Out
	}
	over := func() bool { return o.over != nil && o.over() }
	for {
		if over() {
			return ended{state: "timeout"}, true
		}
		asked := io.Now()
		req := js.Obj{{K: "op", V: "logs"}, {K: "id", V: id}, {K: "offset", V: offset}, {K: "wait", V: engine.LOG_WAIT_MS}}
		if o.streams {
			req = append(req, js.KV{K: "streams", V: true})
		}
		req = append(req, onKV(on)...)
		r := patiently(io, req, on, id, note, o.over, sub)
		if !r.ok() {
			if over() {
				return ended{state: "timeout"}, true
			}
			if on != "" && !r.Is("lost") {
				note(say("cli.follow.again", "why", whyOf(r), "id", id, "on", on, "sub", sub))
			} else {
				note(whyOf(r))
			}
			return ended{}, false
		}
		text := ""
		if raw, ok := r.M["text"]; ok && string(raw) != "null" {
			text = js.String(raw)
		}
		if text != "" {
			for _, l := range strings.Split(strings.TrimSuffix(text, "\n"), "\n") {
				switch {
				case strings.HasPrefix(l, errMark):
					errf(l[1:])
				case strings.HasPrefix(l, noteMark):
					note(l[1:])
				default:
					io.Out(l)
				}
			}
		}
		off, _ := r.Num("offset")
		offset = int64(off)
		state := r.String("state")
		if r.Is("final") {
			reason, _ := r.Str("reason")
			rs := ""
			if reason != "" {
				mac := on
				if mac == "" {
					mac = say("cli.this-mac")
				}
				rs = ": " + engine.ReasonText(reason, mac, on)
			}
			note(say("cli.follow.ended", "id", id, "state", state, "reason", rs))
			return ended{state: state, reason: reason}, true
		}
		if state != said && state == "waiting" {
			note(say("cli.follow.waiting", "id", id))
		}
		said = state
		// The agent held the read until there was something to show (LOG_WAIT_MS). One that answered sooner with
		// nothing (an older one), and any read of a paired Mac, each a signed exchange, waits out the second.
		soon := 1_000 - (io.Now() - asked)
		if (text == "" || on != "") && soon > 0 {
			io.Sleep(soon)
		}
	}
}

// outputs brings the item's out/ folder into dir here. A private job's leave the Mac that ran it only once they
// are here. A file already in dir stops it, named, unless force.
func outputs(io Io, id, dir, on string, force bool) bool {
	r := patiently(io, append(js.Obj{{K: "op", V: "outputs"}, {K: "id", V: id}}, onKV(on)...), on, id, io.Out, nil, "logs")
	if !r.ok() {
		io.Out(whyOf(r))
		return false
	}
	abs, _ := filepath.Abs(dir)
	if why := io.Unpack(r.String("file"), abs, force); why != "" {
		io.Out(why)
		return false
	}
	io.Out(say("cli.outputs.in", "id", id, "dir", abs))
	if r.Is("private") {
		got := io.Call(append(js.Obj{{K: "op", V: "outputs-got"}, {K: "id", V: id}}, onKV(on)...))
		if !got.ok() {
			w := on
			if w == "" {
				w = say("cli.this-mac-cap")
			}
			io.Out(say("cli.outputs.kept", "where", w, "id", id, "why", whyOf(got)))
		}
	}
	return true
}

// logCmd: the last 100 lines, or those since --since; --follow then prints each new line as it comes, until that
// Mac stops answering (or Ctrl-C). As text for a person, or --json: each line as a JSON line.
func logCmd(c *ctx, on string) int {
	io, f := c.io, c.flags
	jsonOut := f.Truthy("json")
	fail := func(why string) int {
		if jsonOut {
			io.Out(string(js.Marshal(js.Obj{{K: "ok", V: false}, {K: "why", V: why}})))
		} else {
			io.Out(why)
		}
		return 1
	}
	var sinceMs float64
	if s, ok := f.Str("since"); ok {
		sinceMs, _ = durationOf(s)
	}
	if f.Has("since") && sinceMs == 0 {
		s := f.text("since")
		if f.True("since") {
			s = ""
		}
		return fail(say("cli.log.bad-since", "since", s))
	}
	at := onKV(on)
	if jsonOut {
		at = append(at, js.KV{K: "json", V: true})
	}
	print := func(r Reply) {
		if r.Truthy("tail") {
			io.Out(r.String("tail"))
		}
	}
	req := append(js.Obj{{K: "op", V: "log"}}, at...)
	if sinceMs != 0 {
		req = append(req, js.KV{K: "sinceMs", V: sinceMs})
	}
	r := io.Call(req)
	if !r.ok() {
		return fail(whyOf(r))
	}
	onText := ""
	if on != "" {
		onText = " " + say("cli.on", "mac", on)
	}
	if !jsonOut && r.Truthy("cut") {
		io.Out(say("cli.log.cut", "path", engine.LOG_PATH, "on", onText))
	}
	if !jsonOut && !r.Truthy("tail") && !f.Truthy("follow") {
		if sinceMs != 0 {
			io.Out(say("cli.log.none-since", "on", onText, "since", f.text("since")))
		} else {
			io.Out(say("cli.log.empty"))
		}
	} else {
		print(r)
	}
	if !f.Truthy("follow") {
		return 0
	}
	endAt, isNum := r.Num("end")
	for {
		if !isNum || !js.IsInteger(endAt) || math.Abs(endAt) > end {
			w := say("cli.here")
			if on != "" {
				w = say("cli.on", "mac", on)
			}
			return fail(say("cli.log.cant-follow", "where", " "+w))
		}
		n := io.Call(append(js.Obj{{K: "op", V: "log"}, {K: "offset", V: endAt}}, at...))
		if !n.ok() {
			return fail(whyOf(n))
		}
		if n.Truthy("tail") {
			print(n)
		} else {
			io.Sleep(1_000)
		}
		endAt, isNum = n.Num("end")
	}
}
