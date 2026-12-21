//go:build testhooks

package agent

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// The tests' bridge (test/go-agent.ts): in a build with the testhooks tag only, never a shipped one. With
// TASKBOX_TEST_AGENT naming a folder of two pipes, this process is one test Mac's agent, and everything around it is
// the test's: its clock, its network, its executors, its key, its log. The test reads the pipes with its thread
// held, so its world stands still while this agent works, and goes on only once the loop here is quiet (an idle
// line, tagged with the last line the test sent): what settle() gives a TypeScript agent.
//
// Lines out: {t:"call",id,fn,args,sync} (the agent asks the test), {t:"ret",id,v|err} (its answer to the test's
// call), {t:"idle",seq}. Lines in: {t:"call",id,seq,now,fn,args}, {t:"ret",id,seq,now,v|err}, {t:"fire",seq,now,timer}.

type bridge struct {
	l     *Loop
	w     *bufio.Writer
	wmu   sync.Mutex
	seq   atomic.Int64
	now   atomic.Int64
	next  atomic.Int64
	mu    sync.Mutex
	syncs map[int64]chan inLine
	waits map[int64]*Future[inLine]
	// timers by the test clock's own id; each fires on the loop
	timers  map[int64]func()
	a       *Agent
	closers map[int64]func()
	ins     map[int64]*Incoming
	inside  int         // sync calls to the test under way (under mu)
	inline  chan inLine // the test's calls that came during one: run by the goroutine waiting on it
}

type inLine struct {
	T     string            `json:"t"`
	ID    int64             `json:"id"`
	Seq   int64             `json:"seq"`
	Now   int64             `json:"now"`
	Fn    string            `json:"fn"`
	Args  []json.RawMessage `json:"args"`
	V     json.RawMessage   `json:"v"`
	Err   *jsError          `json:"err"`
	Timer int64             `json:"timer"`
	Execs *[]execSpec       `json:"execs"`
	// In: the agent's sync call the test made this one from, inside its answer to it: run at once, by the goroutine
	// waiting on that call (what a nested call is). A call with none that crosses a sync call in the pipes waits
	// its turn on the loop.
	In int64 `json:"in"`
	// Has: the deps the test's Mac has now, when that changed (a test may give one after the agent is made).
	Has *[]string `json:"has"`
}

type execSpec struct {
	Name    string   `json:"name"`
	Handles []string `json:"handles"`
}

type jsError struct {
	Name    string `json:"name"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Direct  bool   `json:"direct"`
}

func (e *jsError) Error() string { return e.Message }

func (e *jsError) unreached() error {
	return &Unreached{Name: e.Name, Code: e.Code, Message: e.Message, Direct: e.Direct}
}

// trail keeps the last lines each way, for a hang's dump (SIGUSR1: them and every goroutine's stack, on stderr).
var trail struct {
	sync.Mutex
	lines []string
}

func note(dir string, line []byte) {
	trail.Lock()
	defer trail.Unlock()
	l := string(line)
	if len(l) > 300 {
		l = l[:300]
	}
	trail.lines = append(trail.lines, dir+" "+l)
	if len(trail.lines) > 40 {
		trail.lines = trail.lines[1:]
	}
}

func dumpOnSignal() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGUSR1)
	go func() {
		for range ch {
			trail.Lock()
			fmt.Fprintf(os.Stderr, "go-agent %d: last lines:\n%s\n", os.Getpid(), strings.Join(trail.lines, "\n"))
			trail.Unlock()
			buf := make([]byte, 1<<20)
			fmt.Fprintf(os.Stderr, "%s\n", buf[:runtime.Stack(buf, true)])
		}
	}()
}

func (b *bridge) write(v any) {
	line := append(js.Marshal(v), '\n')
	note(">", line)
	b.wmu.Lock()
	defer b.wmu.Unlock()
	b.w.Write(line)
	b.w.Flush()
}

// call asks the test, holding the loop. sync: the test answers at once, and the loop stays held meanwhile (what a
// plain function call is); else the loop is let go until the answer comes (an await).
func (b *bridge) call(fn string, sync bool, args ...any) (json.RawMessage, *jsError) {
	id := b.next.Add(1)
	if args == nil {
		args = []any{}
	}
	if sync {
		ch := make(chan inLine, 1)
		b.mu.Lock()
		b.syncs[id] = ch
		b.inside++
		b.mu.Unlock()
		b.write(js.Obj{{K: "t", V: "call"}, {K: "id", V: id}, {K: "fn", V: fn}, {K: "args", V: args}, {K: "sync", V: true}})
		for {
			select {
			case r := <-ch:
				b.mu.Lock()
				b.inside--
				var left []inLine
				if b.inside == 0 {
					for len(b.inline) > 0 {
						left = append(left, <-b.inline)
					}
				}
				b.mu.Unlock()
				for _, m := range left {
					b.l.Go(func() { b.serve(m) })
				}
				b.took(r)
				return r.V, r.Err
			case m := <-b.inline:
				// The test called this agent while it waited here: what a nested call is, run now, holding the loop.
				b.serve(m)
			}
		}
	}
	f := NewFuture[inLine](b.l)
	b.mu.Lock()
	b.waits[id] = f
	b.mu.Unlock()
	b.write(js.Obj{{K: "t", V: "call"}, {K: "id", V: id}, {K: "fn", V: fn}, {K: "args", V: args}})
	r := f.Wait()
	return r.V, r.Err
}

func (b *bridge) took(r inLine) {
	if r.Execs != nil && b.a != nil {
		b.a.d.Executors = b.executors(*r.Execs)
	}
	if r.Has != nil && b.a != nil {
		has := map[string]bool{}
		for _, h := range *r.Has {
			has[h] = true
		}
		b.optional(&b.a.d, has)
	}
	// The latest line read, not the one being run: a line queued behind a sync call runs after a later one.
	for {
		was := b.seq.Load()
		if r.Seq <= was || b.seq.CompareAndSwap(was, r.Seq) {
			break
		}
	}
	if r.Now != 0 {
		b.now.Store(r.Now)
	}
}

func (b *bridge) read(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1<<20), 1<<30)
	for sc.Scan() {
		var m inLine
		note("<", sc.Bytes())
		if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
			fmt.Fprintf(os.Stderr, "go-agent: a line from the test didn't read: %v\n", err)
			os.Exit(3)
		}
		switch m.T {
		case "ret":
			b.mu.Lock()
			ch, isSync := b.syncs[m.ID]
			f := b.waits[m.ID]
			delete(b.syncs, m.ID)
			delete(b.waits, m.ID)
			b.mu.Unlock()
			if isSync {
				ch <- m
			} else if f != nil {
				b.l.Go(func() { b.took(m); f.Resolve(m) })
			}
		case "call":
			b.mu.Lock()
			if _, waiting := b.syncs[m.In]; m.In != 0 && waiting {
				b.inline <- m
				b.mu.Unlock()
				continue
			}
			b.mu.Unlock()
			b.l.Go(func() { b.serve(m) })
		case "now":
			// The test's clock moved, or its deps changed, with nothing for this agent: what a socket's request
			// reads as now, and what it has.
			b.now.Store(m.Now)
			if m.Execs != nil || m.Has != nil {
				b.l.Go(func() { b.took(m) })
			}
		case "fire":
			b.l.Go(func() {
				b.took(m)
				b.mu.Lock()
				f := b.timers[m.Timer]
				delete(b.timers, m.Timer)
				b.mu.Unlock()
				if f != nil {
					f()
				}
			})
		}
	}
	os.Exit(0) // the test closed its end: this Mac is gone
}

// serve answers one of the test's calls, holding the loop.
func (b *bridge) serve(m inLine) {
	b.took(m)
	v, err := b.dispatch(m.Fn, m.Args)
	if err != nil {
		b.write(js.Obj{{K: "t", V: "ret"}, {K: "id", V: m.ID}, {K: "err", V: js.Obj{{K: "message", V: err.Error()}}}})
		return
	}
	b.write(js.Obj{{K: "t", V: "ret"}, {K: "id", V: m.ID}, {K: "v", V: v}})
}

// ServeBridge runs one test Mac's agent over the pipes in dir, until the test closes them.
func ServeBridge(dir string) {
	dumpOnSignal()
	heard := map[string]bool{}
	var b *bridge
	onLogHook = func(log string) {
		if !heard[log] {
			heard[log] = true
			b.call("onLog", true, log)
		}
	}
	w, err := os.OpenFile(filepath.Join(dir, "req"), os.O_WRONLY, 0)
	if err != nil {
		os.Exit(3)
	}
	r, err := os.Open(filepath.Join(dir, "ans"))
	if err != nil {
		os.Exit(3)
	}
	b = &bridge{l: &Loop{}, w: bufio.NewWriter(w), syncs: map[int64]chan inLine{}, waits: map[int64]*Future[inLine]{}, timers: map[int64]func(){}, closers: map[int64]func(){}, ins: map[int64]*Incoming{}, inline: make(chan inLine, 1024)}
	b.l.Quiet = func() { b.write(js.Obj{{K: "t", V: "idle"}, {K: "seq", V: b.seq.Load()}}) }
	b.l.Panicked = func(why string) {
		fmt.Fprintln(os.Stderr, "go-agent: panicked:", why)
		b.write(js.Obj{{K: "t", V: "call"}, {K: "id", V: b.next.Add(1)}, {K: "fn", V: "panicked"}, {K: "args", V: []any{why}}, {K: "sync", V: false}})
	}
	b.read(r)
}

// --- For a package above this one: the background process put together (service), served on the same pipes ---

// Bridge is one test Mac's pipes.
type Bridge = bridge

// BridgeExt serves the calls a package above this one adds (handled), before this one's own.
var BridgeExt func(b *Bridge, fn string, args []json.RawMessage) (v any, handled bool, err error)

// Call asks the test, holding the loop, as the agent's deps do.
func (b *bridge) Call(fn string, sync bool, args ...any) (json.RawMessage, error) {
	v, err := b.call(fn, sync, args...)
	if err != nil {
		return nil, err
	}
	return v, nil
}

func (b *bridge) Loop() *Loop { return b.l }

// DepsOf is the deps the test's setup (new's argument) names, each part the test's own.
func (b *bridge) DepsOf(raw json.RawMessage) (Deps, error) {
	var s setup
	if err := json.Unmarshal(raw, &s); err != nil {
		return Deps{}, err
	}
	return b.deps(s), nil
}

// SetAgent is the agent the test's calls act on.
func (b *bridge) SetAgent(a *Agent) { b.a = a }

// --- What the agent reads, from the test ---

type bClock struct{ b *bridge }

func (c bClock) Now() int64 { return c.b.now.Load() }
func (c bClock) After(ms int64, f func()) func() {
	v, _ := c.b.call("after", true, ms)
	var id int64
	json.Unmarshal(v, &id)
	c.b.mu.Lock()
	c.b.timers[id] = f
	c.b.mu.Unlock()
	return func() {
		c.b.mu.Lock()
		_, live := c.b.timers[id]
		delete(c.b.timers, id)
		c.b.mu.Unlock()
		if live {
			c.b.call("cancel", true, id)
		}
	}
}

type bKey struct {
	b   *bridge
	key string
}

func (k bKey) Key() string { return k.key }
func (k bKey) Sign(message, namespace string) (string, error) {
	v, err := k.b.call("sign", false, message, namespace)
	if err != nil {
		return "", err
	}
	var s string
	json.Unmarshal(v, &s)
	return s, nil
}

type bHost struct{ b *bridge }

func (h bHost) Facts() (HostFacts, error) {
	v, err := h.b.call("facts", false)
	if err != nil {
		return HostFacts{}, err
	}
	var f HostFacts
	json.Unmarshal(v, &f.Facts)
	var extra struct {
		Addresses map[string]bool   `json:"addresses"`
		Names     map[string]string `json:"names"`
	}
	json.Unmarshal(v, &extra)
	f.Addresses, f.Names = extra.Addresses, extra.Names
	return f, nil
}

func (h bHost) Boot() (string, error) {
	v, err := h.b.call("boot", false)
	if err != nil {
		return "", err
	}
	var s string
	json.Unmarshal(v, &s)
	return s, nil
}

type bTransport struct{ b *bridge }

func (t bTransport) raw(fn string, args ...any) (json.RawMessage, error) {
	v, err := t.b.call(fn, false, args...)
	if err != nil {
		return nil, err.unreached()
	}
	return v, nil
}

func certArg(cert string) any {
	if cert == "" {
		return nil
	}
	return cert
}

func (t bTransport) Post(address string, e Envelope, timeoutMs int64, cert string) (json.RawMessage, error) {
	return t.raw("post", address, e, timeoutMs, certArg(cert))
}

func (t bTransport) Hello(address string, timeoutMs int64, saw Saw) (json.RawMessage, error) {
	v, err := t.raw("hello", address, timeoutMs)
	if err != nil {
		return nil, err
	}
	var r struct {
		V   json.RawMessage `json:"v"`
		Saw []*string       `json:"saw"`
	}
	json.Unmarshal(v, &r)
	if len(r.Saw) == 2 && saw != nil {
		var cert, at string
		if r.Saw[0] != nil {
			cert = *r.Saw[0]
		}
		if r.Saw[1] != nil {
			at = *r.Saw[1]
		}
		saw(cert, at)
	}
	return r.V, nil
}

func (t bTransport) Upload(address string, e Envelope, file string, timeoutMs int64, cert string) (json.RawMessage, error) {
	return t.raw("upload", address, e, file, timeoutMs, certArg(cert))
}

func (t bTransport) Download(address string, e Envelope, file string, timeoutMs int64, cert string) (json.RawMessage, error) {
	return t.raw("download", address, e, file, timeoutMs, certArg(cert))
}

func (t bTransport) TLS(address string) bool {
	v, _ := t.b.call("tls", true, address)
	return string(v) == "true"
}

func (t bTransport) Probe(address string, timeoutMs int64) string {
	v, err := t.b.call("probe", false, address, timeoutMs)
	if err != nil {
		return "refused"
	}
	var s string
	json.Unmarshal(v, &s)
	return s
}

type bExecutor struct {
	b       *bridge
	i       int
	name    string
	handles []string
}

func (x bExecutor) Name() string      { return x.name }
func (x bExecutor) Handles() []string { return x.handles }
func (x bExecutor) Takes(e engine.Effect, _ ExecutorCtx) bool {
	v, _ := x.b.call("exec.takes", true, x.i, e)
	return string(v) != "false"
}
func (x bExecutor) Handle(e engine.Effect, _ ExecutorCtx) error {
	_, err := x.b.call("exec.handle", false, x.i, e)
	if err != nil {
		return err
	}
	return nil
}
func (x bExecutor) Alive(_ ExecutorCtx) ([]string, error) {
	v, err := x.b.call("exec.alive", false, x.i)
	if err != nil {
		return nil, err
	}
	var out []string
	json.Unmarshal(v, &out)
	return out, nil
}
func (x bExecutor) Halt() error {
	_, err := x.b.call("exec.halt", false, x.i)
	if err != nil {
		return err
	}
	return nil
}
func (x bExecutor) Observe(_ ExecutorCtx) ([]engine.VM, bool, error) {
	v, err := x.b.call("exec.observe", false, x.i)
	if err != nil {
		return nil, false, err
	}
	var o struct {
		VMs *[]engine.VM `json:"vms"`
	}
	json.Unmarshal(v, &o)
	if o.VMs == nil {
		return nil, false, nil
	}
	return *o.VMs, true, nil
}
func (x bExecutor) VMs() ([]VMSeen, error) {
	v, err := x.b.call("exec.vms", false, x.i)
	if err != nil {
		return nil, err
	}
	var out []VMSeen
	json.Unmarshal(v, &out)
	return out, nil
}

type bLifecycle struct{ b *bridge }

func (c bLifecycle) Handle(e engine.Effect, _ func(engine.Event)) error {
	_, err := c.b.call("lifecycle.handle", false, e)
	if err != nil {
		return err
	}
	return nil
}

func (c bLifecycle) Plan() (json.RawMessage, bool) {
	v, err := c.b.call("lifecycle.plan", false)
	return v, err == nil && string(v) != "null"
}

// setup is the test's agent deps: what it has, and its data.
type setup struct {
	Paths     Paths       `json:"paths"`
	Self      engine.Self `json:"self"`
	Version   string      `json:"version"`
	Key       string      `json:"key"`
	Now       int64       `json:"now"`
	Has       []string    `json:"has"`
	Executors []execSpec  `json:"executors"`
	Pid       int         `json:"pid"`
}

func (b *bridge) executors(specs []execSpec) []Executor {
	out := []Executor{}
	for i, x := range specs {
		out = append(out, bExecutor{b, i, x.Name, x.Handles})
	}
	return out
}

func (b *bridge) deps(s setup) Deps {
	has := map[string]bool{}
	for _, h := range s.Has {
		has[h] = true
	}
	b.now.Store(s.Now)
	d := Deps{Paths: s.Paths, Clock: bClock{b}, Loop: b.l, Self: s.Self, Version: s.Version, Key: bKey{b, s.Key}, Host: bHost{b}, Transport: bTransport{b},
		Lifecycle: bLifecycle{b}, Hostname: "test", Pid: s.Pid}
	d.Notify = func(text string) { b.call("notify", true, text) }
	d.Log = func(msg, level string, attrs js.Obj) {
		if level == "" {
			level = "info"
		}
		if attrs == nil {
			b.call("log", true, msg, level)
			return
		}
		b.call("log", true, msg, level, attrs)
	}
	d.Executors = b.executors(s.Executors)
	b.optional(&d, has)
	return d
}

// optional sets the deps a test may give or take away (has), each with its own nil when it's not there.
func (b *bridge) optional(d *Deps, has map[string]bool) {
	str := func(fn string) string {
		v, _ := b.call(fn, true)
		var x string
		json.Unmarshal(v, &x)
		return x
	}
	d.Person, d.Handover, d.Update, d.About, d.Restart, d.RestartDue, d.Connect, d.Stats, d.AppStats, d.OtlpFetch = nil, nil, nil, nil, nil, nil, nil, nil, nil, nil
	if has["person"] {
		d.Person = func() string { return str("person") }
	}
	if has["handover"] {
		d.Handover = func() *Handover {
			v, _ := b.call("handover", true)
			if string(v) == "null" || len(v) == 0 {
				return nil
			}
			var h struct{ State, Old, Sig string }
			json.Unmarshal(v, &h)
			return &Handover{State: h.State, Old: h.Old, Sig: h.Sig}
		}
	}
	if has["update"] {
		d.Update = func() js.Obj {
			v, err := b.call("update", false)
			if err != nil {
				return js.Obj{{K: "ok", V: false}, {K: "why", V: err.Message}}
			}
			o, _ := orderedObject(v)
			for i := range o {
				var x any
				json.Unmarshal(o[i].V.(json.RawMessage), &x)
				if o[i].K == "ok" {
					o[i].V = x
				}
			}
			return o
		}
	}
	if has["about"] {
		d.About = func() (MacPart, error) {
			v, err := b.call("about", false)
			if err != nil {
				return MacPart{}, err
			}
			var m MacPart
			return m, json.Unmarshal(v, &m)
		}
	}
	if has["restart"] {
		d.Restart = func() { b.call("restart", true) }
	}
	if has["restartDue"] {
		d.RestartDue = func() string { return str("restartDue") }
	}
	if has["connect"] {
		d.Connect = func(e engine.Effect, _ func(engine.Event)) error {
			_, err := b.call("connect", false, e)
			if err != nil {
				return err
			}
			return nil
		}
	}
	if has["stats"] {
		d.Stats = func() ProcStats {
			v, _ := b.call("stats", true)
			var p ProcStats
			json.Unmarshal(v, &p)
			return p
		}
	}
	if has["appStats"] {
		d.AppStats = func(pid int) (AppFigures, bool) {
			v, _ := b.call("appStats", true, pid)
			var f AppFigures
			return f, string(v) != "null" && json.Unmarshal(v, &f) == nil
		}
	}
	if has["otlpFetch"] {
		d.OtlpFetch = func(url, body string, timeoutMs int64) *Future[PostResult] {
			f := NewFuture[PostResult](b.l)
			b.l.Go(func() {
				v, err := b.call("otlpFetch", false, url, body, timeoutMs)
				if err != nil {
					f.Resolve(PostResult{Err: err.Message})
					return
				}
				var r PostResult
				json.Unmarshal(v, &r)
				f.Resolve(r)
			})
			return f
		}
	}
}

// --- The test's calls ---

func arg[T any](args []json.RawMessage, i int) T {
	var v T
	if i < len(args) && args[i] != nil {
		json.Unmarshal(args[i], &v)
	}
	return v
}

func rawArg(args []json.RawMessage, i int) json.RawMessage {
	if i < len(args) && len(args[i]) > 0 && string(args[i]) != "null" {
		return args[i]
	}
	return nil
}

func strPtr(args []json.RawMessage, i int) *string {
	if r := rawArg(args, i); r != nil && isString(r) {
		s := arg[string](args, i)
		return &s
	}
	return nil
}

func numArg(args []json.RawMessage, i int, def float64) float64 {
	if r := rawArg(args, i); r != nil {
		return bodyOf(json.RawMessage(`{"x":`+string(r)+`}`)).Number("x", def)
	}
	return def
}

func wantOf(r json.RawMessage) LogWant {
	b := bodyOf(r)
	var w LogWant
	if n, ok := b.Num("since"); ok {
		t := int64(n)
		w.Since = &t
	} else if n, ok := b.Num("offset"); ok {
		o := int64(n)
		w.Offset = &o
	} else {
		n := 100
		if l, ok := b.Num("lines"); ok {
			n = int(l)
		}
		w.Lines = &n
	}
	return w
}

func eventArg(args []json.RawMessage, i int) (engine.Event, error) {
	var e engine.Event
	r := rawArg(args, i)
	if r == nil {
		return e, errors.New("no event")
	}
	if err := json.Unmarshal(r, &e); err != nil {
		return e, err
	}
	return e, nil
}

func resultObj(r engine.Result) js.Obj {
	o := js.Obj{{K: "fired", V: r.Fired}, {K: "effects", V: r.Effects}, {K: "storedChanged", V: r.StoredChanged}}
	if r.Refused != nil {
		o = append(o, js.KV{K: "refused", V: r.Refused})
	}
	return o
}

func (b *bridge) dispatch(fn string, args []json.RawMessage) (v any, err error) {
	defer func() {
		if x := recover(); x != nil {
			err = fmt.Errorf("go-agent: %s panicked: %v\n%s", fn, x, debug.Stack())
		}
	}()
	if BridgeExt != nil {
		if v, ok, err := BridgeExt(b, fn, args); ok {
			return v, err
		}
	}
	a := b.a
	if a == nil && fn != "new" {
		return nil, errors.New("go-agent: no agent yet")
	}
	switch fn {
	case "new":
		b.a = New(b.deps(arg[setup](args, 0)))
		return true, nil
	case "start":
		return nil, a.Start(arg[bool](args, 0))
	case "stop":
		a.Stop()
		return nil, nil
	case "quit":
		a.Quit()
		return nil, nil
	case "halt":
		a.Halt(arg[string](args, 0))
		return nil, nil
	case "turn":
		a.Turn()
		return nil, nil
	case "jobSecrets.set":
		a.jobSecrets = setValues(a.jobSecrets, arg[string](args, 0), arg[[]string](args, 1))
		return nil, nil
	case "readPeers":
		a.Peers.ReadPeers()
		return nil, nil
	case "readPeer":
		if why := a.Peers.ReadPeer(arg[string](args, 0)); why != "" {
			return why, nil
		}
		return nil, nil
	case "model":
		return a.Model, nil
	case "set-model":
		var m engine.Model
		if err := json.Unmarshal(args[0], &m); err != nil {
			return nil, err
		}
		a.Model = &m
		return nil, nil
	case "set-model-at":
		var m engine.Model
		if err := setAt(a.Model, &m, args); err != nil {
			return nil, err
		}
		a.Model = &m
		return nil, nil
	case "set-shell-at":
		var sh ShellRecord
		if err := setAt(a.Shell, &sh, args); err != nil {
			return nil, err
		}
		a.Shell = &sh
		return nil, nil
	case "shell":
		return a.Shell, nil
	case "set-shell":
		var s ShellRecord
		if err := json.Unmarshal(args[0], &s); err != nil {
			return nil, err
		}
		a.Shell = &s
		return nil, nil
	case "state":
		o := js.Obj{{K: "notices", V: a.Notices}, {K: "appOpen", V: a.AppOpen}, {K: "started", V: a.Started}, {K: "changes", V: a.Changes}}
		if a.UpdateSaid != nil {
			o = append(o, js.KV{K: "updateSaid", V: a.UpdateSaid})
		}
		if q := a.AskingNow(); q != nil {
			o = append(o, js.KV{K: "asking", V: q})
		}
		return o, nil
	case "set-appOpen":
		a.AppOpen = arg[int](args, 0)
		return nil, nil
	case "local":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		return a.Local(e, rawArg(args, 1), rawArg(args, 2), strPtr(args, 3)), nil
	case "command":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		if e.By == nil {
			return nil, errors.New("go-agent: a command with no by")
		}
		return a.Command(&e, rawArg(args, 1), rawArg(args, 2), strPtr(args, 3)), nil
	case "fact":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		return a.Fact(&e), nil
	case "apply":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		return resultObj(a.Apply(&e)), nil
	case "view":
		return a.View(), nil
	case "status":
		return engine.Status(a.Model, a.Now()), nil
	case "notice":
		a.Notice(arg[string](args, 0))
		return nil, nil
	case "saidUpdate":
		var req map[string]json.RawMessage
		json.Unmarshal(args[0], &req)
		return a.SaidUpdate(req), nil
	case "askPerson":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		var who *engine.Account
		if r := rawArg(args, 1); r != nil {
			who = &engine.Account{}
			json.Unmarshal(r, who)
		}
		return a.AskPerson(e, who), nil
	case "answerAsk":
		return a.AnswerAsk(arg[string](args, 0), rawArg(args, 1), arg[string](args, 2)), nil
	case "about":
		_, raw := a.About()
		return raw, nil
	case "aboutLines":
		ab, _ := a.About()
		lines := AboutLines(ab)
		for i := range lines {
			lines[i] = a.Secretless(lines[i])
		}
		return lines, nil
	case "vms":
		return a.VMs(), nil
	case "vmsFor":
		return a.VMsFor(arg[string](args, 0), nil), nil
	case "stopVm":
		var by *engine.By
		if r := rawArg(args, 1); r != nil {
			by = &engine.By{}
			json.Unmarshal(r, by)
		}
		return a.StopVM(arg[string](args, 0), by), nil
	case "remoteOp":
		var body js.Obj
		if r := rawArg(args, 2); r != nil {
			body, _ = orderedObject(r)
		}
		r := a.RemoteOp(arg[string](args, 0), arg[string](args, 1), body, arg[string](args, 3))
		if r.OK {
			return js.Obj{{K: "ok", V: true}, {K: "body", V: r.Body}}, nil
		}
		o := optS(js.Obj{{K: "ok", V: false}, {K: "why", V: r.Why}}, "code", r.Code)
		if r.Unreached {
			o = append(o, js.KV{K: "unreached", V: true})
		}
		return o, nil
	case "restart":
		return a.Restart(arg[string](args, 0), arg[bool](args, 1)), nil
	case "receive":
		return a.Peers.Receive(rawArg(args, 0), arg[string](args, 1)), nil
	case "receiveUpload":
		// The body, as the test's stream gave it: written to a file first, and the error it ended with, if any.
		f, err := os.Open(arg[string](args, 1))
		if err != nil {
			return nil, err
		}
		defer f.Close()
		var rd io.Reader = f
		if why := arg[string](args, 2); why != "" {
			rd = io.MultiReader(f, errReader{errors.New(why)})
		}
		return a.Peers.ReceiveUpload(rawArg(args, 0), rd), nil
	case "receiveDownload":
		reply, file := a.Peers.ReceiveDownload(rawArg(args, 0))
		o := js.Obj{{K: "reply", V: reply}}
		if file != "" {
			o = append(o, js.KV{K: "file", V: file})
		}
		return o, nil
	case "hello":
		return a.Peers.Hello(arg[bool](args, 0)), nil
	case "send":
		var body js.Obj
		if r := rawArg(args, 2); r != nil {
			body, _ = orderedObject(r)
		}
		if body == nil {
			body = js.Obj{}
		}
		return sentObj(a.Peers.Send(arg[string](args, 0), arg[string](args, 1), rawObjOf(body), arg[string](args, 3))), nil
	case "remote":
		return a.Peers.Remote(arg[string](args, 0), rawArg(args, 1), rawArg(args, 2), rawArg(args, 3), strPtr(args, 4)), nil
	case "pair":
		return a.Peers.Pair(arg[string](args, 0)), nil
	case "confirm":
		return a.Peers.Confirm(arg[string](args, 0), arg[string](args, 1), rawArg(args, 2)), nil
	case "pairing":
		return a.Peers.Pairing(), nil
	case "logOf":
		return a.LogOf(arg[string](args, 0), numArg(args, 1, 0), arg[string](args, 2), arg[bool](args, 3)), nil
	case "logWhen":
		return a.LogWhen(arg[string](args, 0), numArg(args, 1, 0), arg[string](args, 2), arg[bool](args, 3), numArg(args, 4, 0)), nil
	case "outputsOf":
		return a.OutputsOf(arg[string](args, 0), arg[string](args, 1)), nil
	case "outputsGot":
		return a.OutputsGot(arg[string](args, 0), arg[string](args, 1)), nil
	case "fetchOutputs":
		return a.FetchOutputs(arg[string](args, 0), arg[string](args, 1)), nil
	case "forward":
		r := a.Forward(arg[string](args, 0), arg[string](args, 1), int64(numArg(args, 2, 0)))
		if r.OK {
			return js.Obj{{K: "ok", V: true}}, nil
		}
		o := optS(js.Obj{{K: "ok", V: false}, {K: "why", V: r.Why}}, "code", r.Code)
		if r.Unreached {
			o = append(o, js.KV{K: "unreached", V: true})
		}
		return o, nil
	case "incoming":
		in, why := a.Incoming(arg[string](args, 0), rawArg(args, 1), rawArg(args, 2))
		if in == nil {
			return js.Obj{{K: "why", V: why}}, nil
		}
		id := b.next.Add(1)
		b.ins[id] = in
		return js.Obj{{K: "handle", V: id}, {K: "file", V: in.File}}, nil
	case "incoming.write":
		in := b.ins[arg[int64](args, 0)]
		data, _ := base64.StdEncoding.DecodeString(arg[string](args, 1))
		in.Write(data)
		return in.Done(), nil
	case "incoming.finish":
		in := b.ins[arg[int64](args, 0)]
		delete(b.ins, arg[int64](args, 0))
		if why := in.Finish(); why != "" {
			return why, nil
		}
		return nil, nil
	case "incoming.abort":
		in := b.ins[arg[int64](args, 0)]
		delete(b.ins, arg[int64](args, 0))
		in.Abort()
		return nil, nil
	case "ownLog":
		return a.OwnLog(wantOf(rawArg(args, 0)), arg[bool](args, 1)), nil
	case "peerLog":
		r := a.PeerLog(arg[string](args, 0), wantOf(rawArg(args, 1)), arg[bool](args, 2))
		if !r.OK {
			return optS(js.Obj{{K: "ok", V: false}, {K: "why", V: r.Why}}, "code", r.Code), nil
		}
		o := js.Obj{{K: "ok", V: true}, {K: "text", V: r.Text}, {K: "end", V: r.End}}
		if r.Cut {
			o = append(o, js.KV{K: "cut", V: true})
		}
		return o, nil
	case "remoteLog":
		return a.RemoteLog(arg[string](args, 0), arg[string](args, 1), numArg(args, 2, 0), arg[bool](args, 3), numArg(args, 4, 0)), nil
	case "liveSecrets":
		s := a.LiveSecrets()
		if s == nil {
			s = []string{}
		}
		return s, nil
	case "secretless":
		return a.Secretless(arg[string](args, 0)), nil
	case "persist":
		return nil, a.Persist(a.Model)
	case "handovers":
		a.Handovers()
		return nil, nil
	case "myPerson":
		return a.MyPerson(), nil
	case "appWatch":
		id := b.next.Add(1)
		b.closers[id] = a.AppWatch(arg[int](args, 0))
		return id, nil
	case "close":
		if c := b.closers[arg[int64](args, 0)]; c != nil {
			delete(b.closers, arg[int64](args, 0))
			c()
		}
		return nil, nil
	case "watch":
		id := b.next.Add(1)
		b.closers[id] = a.Watch(func() { b.call("watched", true, id) })
		return id, nil
	case "logWritten":
		LogWritten(arg[string](args, 0))
		return nil, nil
	case "ctx.now":
		return a.Ctx().Now(), nil
	case "ctx.item":
		return a.Ctx().Item(arg[string](args, 0)), nil
	case "ctx.service":
		return a.Ctx().Service(arg[string](args, 0)), nil
	case "ctx.me":
		return a.Ctx().Me(), nil
	case "ctx.nameOf":
		return a.Ctx().NameOf(arg[string](args, 0)), nil
	case "ctx.payload":
		if p := a.Ctx().Payload(arg[string](args, 0)); p != nil {
			return p, nil
		}
		return nil, nil
	case "ctx.dir":
		return a.Ctx().Dir(arg[string](args, 0)), nil
	case "ctx.report":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		a.Ctx().Report(e)
		return nil, nil
	case "ctx.log":
		var attrs js.Obj
		if r := rawArg(args, 2); r != nil {
			attrs, _ = orderedObject(r)
		}
		a.Ctx().Log(arg[string](args, 0), arg[string](args, 1), attrs)
		return nil, nil
	case "apply-later":
		e, err := eventArg(args, 0)
		if err != nil {
			return nil, err
		}
		a.l.Go(func() { a.Apply(&e) })
		return nil, nil
	case "peers.openToPairing":
		a.Peers.OpenToPairing()
		return nil, nil
	case "peers.state":
		ops := js.Obj{}
		for _, p := range slices.Sorted(maps.Keys(a.Peers.Ops)) {
			ops = append(ops, js.KV{K: p, V: a.Peers.Ops[p]})
		}
		o := js.Obj{{K: "openForPairing", V: a.Peers.OpenForPairing()}, {K: "directInUse", V: a.Peers.DirectInUse()}, {K: "ops", V: ops},
			{K: "strangersHeld", V: a.Peers.Strangers.Held()}, {K: "bucketsHeld", V: a.Peers.Buckets.Held()}, {K: "signs", V: a.Peers.Cap.Signs}}
		if a.Peers.TLS != nil {
			o = append(o, js.KV{K: "tls", V: a.Peers.TLS})
		}
		return o, nil
	case "peers.setTls":
		if r := rawArg(args, 0); r != nil {
			var st peer.Statement
			json.Unmarshal(r, &st)
			a.Peers.TLS = &st
		} else {
			a.Peers.TLS = nil
		}
		return nil, nil
	case "peers.saw":
		a.Peers.Saw(arg[map[string]bool](args, 0), arg[map[string]string](args, 1))
		return nil, nil
	case "peers.setOps":
		if arg[bool](args, 2) { // kept, its ops maybe unknown (nil), as a Map holds undefined
			a.Peers.Ops[arg[string](args, 0)] = arg[[]string](args, 1)
		} else {
			delete(a.Peers.Ops, arg[string](args, 0))
		}
		return nil, nil
	case "peers.strangers.take":
		return a.Peers.Strangers.Take(arg[string](args, 0), int64(numArg(args, 1, 0))), nil
	case "peers.seen.size":
		return a.Peers.seen.Size(), nil
	case "peers.pending.clear":
		clear(a.Peers.pending)
		return nil, nil
	case "peers.blocked":
		if p, ok := a.Peers.Blocked(arg[string](args, 0)); ok {
			return p, nil
		}
		return nil, nil
	case "exporter.tick":
		a.Exporter.Tick()
		return nil, nil
	case "exporter.status":
		return a.Exporter.Status, nil
	case "telemetry.snapshot":
		return a.Telemetry.Snapshot(a.Model, int64(numArg(args, 0, float64(a.Now()))), a.d.Pid), nil
	case "ticker.wakeups":
		return a.Ticker.Wakeups, nil
	}
	return nil, fmt.Errorf("go-agent: no call %s here", fn)
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

// rawObjOf keeps a body's raw values as they came.
func rawObjOf(o js.Obj) js.Obj { return o }

func sentObj(s Sent) js.Obj {
	if s.OK {
		return js.Obj{{K: "ok", V: true}, {K: "key", V: s.Key}, {K: "body", V: s.Body}}
	}
	o := optS(js.Obj{{K: "ok", V: false}, {K: "why", V: s.Why}}, "code", s.Code)
	for _, f := range []struct {
		k string
		v bool
	}{{"unreached", s.Unreached}, {"unsigned", s.Unsigned}, {"unsent", s.Unsent}} {
		if f.v {
			o = append(o, js.KV{K: f.k, V: true})
		}
	}
	return o
}

// setAt is a test's write into the model or shell record, by path: the value at path set (or deleted), the rest as
// it was.
func setAt(from any, into any, args []json.RawMessage) error {
	root, err := orderedTree(js.Marshal(from))
	if err != nil {
		return err
	}
	path := arg[[]string](args, 0)
	var v any
	if r := rawArg(args, 1); r != nil {
		if v, err = orderedTree(r); err != nil {
			return err
		}
	}
	del := arg[bool](args, 2)
	if len(path) == 0 {
		return errors.New("go-agent: a write with no path")
	}
	if root, err = writeAt(root, path, v, del); err != nil {
		return err
	}
	b, err := json.Marshal(root)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, into)
}

// writeAt gives node with the value at path set or deleted; an array grows by one at its end, and its length is
// what its items make it.
func writeAt(node any, path []string, v any, del bool) (any, error) {
	k := path[0]
	switch c := node.(type) {
	case *oObj:
		if len(path) == 1 {
			if del {
				c.del(k)
			} else {
				c.set(k, v)
			}
			return c, nil
		}
		next, err := writeAt(c.vals[k], path[1:], v, del)
		c.set(k, next)
		return c, err
	case []any:
		if k == "length" && len(path) == 1 {
			if n, ok := v.(json.Number); ok {
				if i, err := n.Int64(); err == nil && int(i) <= len(c) {
					return c[:int(i)], nil
				}
			}
			return c, nil
		}
		i, err := strconv.Atoi(k)
		if err != nil || i < 0 || i > len(c) {
			return c, fmt.Errorf("go-agent: no %s in the path %v", k, path)
		}
		if i == len(c) {
			c = append(c, nil)
		}
		if len(path) == 1 {
			if del {
				c[i] = nil
			} else {
				c[i] = v
			}
			return c, nil
		}
		next, err := writeAt(c[i], path[1:], v, del)
		c[i] = next
		return c, err
	}
	return node, fmt.Errorf("go-agent: no %s to write under", k)
}

// oObj is a JSON object that keeps its keys' order, as the model's maps do (a test's write mustn't reorder them).
type oObj struct {
	keys []string
	vals map[string]any
}

func (o *oObj) set(k string, v any) {
	if _, ok := o.vals[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.vals[k] = v
}

func (o *oObj) del(k string) {
	if _, ok := o.vals[k]; ok {
		delete(o.vals, k)
		o.keys = slices.DeleteFunc(o.keys, func(x string) bool { return x == k })
	}
}

func (o *oObj) MarshalJSON() ([]byte, error) {
	var b []byte
	b = append(b, '{')
	for i, k := range o.keys {
		if i > 0 {
			b = append(b, ',')
		}
		kb, _ := json.Marshal(k)
		vb, err := json.Marshal(o.vals[k])
		if err != nil {
			return nil, err
		}
		b = append(append(append(b, kb...), ':'), vb...)
	}
	return append(b, '}'), nil
}

// orderedTree reads JSON with each object's keys kept in order.
func orderedTree(raw []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var read func() (any, error)
	read = func() (any, error) {
		t, err := d.Token()
		if err != nil {
			return nil, err
		}
		switch t {
		case json.Delim('{'):
			o := &oObj{vals: map[string]any{}}
			for d.More() {
				kt, err := d.Token()
				if err != nil {
					return nil, err
				}
				v, err := read()
				if err != nil {
					return nil, err
				}
				o.set(kt.(string), v)
			}
			_, err := d.Token()
			return o, err
		case json.Delim('['):
			a := []any{}
			for d.More() {
				v, err := read()
				if err != nil {
					return nil, err
				}
				a = append(a, v)
			}
			_, err := d.Token()
			return a, err
		}
		return t, nil
	}
	return read()
}
