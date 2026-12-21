package agent

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The background process (agent.ts): it owns this Mac's one engine model. It loads it (recovering after a crash,
// power cut or reboot through the agent-started rows of docs/state-machine.md), feeds the engine time, observed
// facts and events, saves each change atomically before anything acts on it, and hands the effects to the
// executors, the network or the install's own handlers. Nothing else changes the model: the CLI and peers send
// events here. Every method is called holding the loop.

const (
	TurnMs = 5_000 // facts and a tick: the clock moves leases, timeouts and starts
	// No step for this long while the turns run means the Mac slept (or its clock jumped).
	WokeMs        = 3 * TurnMs
	ObserveMs     = 20_000 // the most a turn waits for one observer
	BeatMs        = 60_000 // the agent's own heartbeat reaches this far
	ReadTimeoutMs = 20_000 // a peer read gives up after this
	QuitWaitMs    = 30_000 // Quit waits this long for cancelled work to clean up
	QuitTellMs    = 5_000  // and this long for paired Macs to hear it stopped
	PlaceRetryMs  = 2 * 60_000
	NoticesKept   = 20
	AskPersonMs   = 120_000 // how long the command line waits for the person to answer in Taskbox
	PayloadMax    = 64 * 1024
	// SourceFile is a job's code, in its folder (work/order.ts).
	SourceFile = "source.tar"
)

// OPS is what this version answers beyond what every paired Mac does, told in hello and each status reply.
var OPS = []string{"about", "vm-list", "vm-stop", "update", "restart", "log-since", "outputs-got", "items", "hand-over"}

var ownVM = regexp.MustCompile(`^tb-[A-Za-z0-9._-]{1,64}$`)
var itemID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)

// BytesMs is how long bytes may take between Macs: a minute, and a second per 4 MB.
func BytesMs(size int64) int64 { return 60_000 + (size+4*(1<<20)-1)/(4*(1<<20))*1000 }

// Notice is something a person should see: shown in the watch view, and logged.
type Notice struct {
	ID   string `json:"id"`
	At   int64  `json:"at"`
	Text string `json:"text"`
}

// Answer is a command's answer: ok, the rows that fired and the status after; or why not, its code, unsure (a
// placement whose reply was lost) and the person's yes it needs.
type Answer struct {
	OK      bool
	Fired   []string
	Status  *engine.StatusAnswer
	Address string // where this Mac reached the peer (remote only)
	Why     string
	Code    string
	Unsure  bool
	Person  string
}

func (a Answer) MarshalJSON() ([]byte, error) {
	if a.OK {
		fired := a.Fired
		if fired == nil {
			fired = []string{}
		}
		o := js.Obj{{K: "ok", V: true}, {K: "fired", V: fired}}
		if a.Status != nil {
			o = append(o, js.KV{K: "status", V: a.Status})
		}
		return optS(o, "address", a.Address).MarshalJSON()
	}
	o := optS(js.Obj{{K: "ok", V: false}, {K: "why", V: a.Why}}, "code", a.Code)
	if a.Unsure {
		o = append(o, js.KV{K: "unsure", V: true})
	}
	return optS(o, "person", a.Person).MarshalJSON()
}

func no(why, code string) Answer { return Answer{Why: why, Code: code} }

// Said is an op's answer in words: ok and what was said, or why not.
type Said struct {
	OK   bool
	Said string
	Why  string
}

func (s Said) MarshalJSON() ([]byte, error) {
	if s.OK {
		return js.Obj{{K: "ok", V: true}, {K: "said", V: s.Said}}.MarshalJSON()
	}
	return js.Obj{{K: "ok", V: false}, {K: "why", V: s.Why}}.MarshalJSON()
}

// LogChunk is an item's log or outputs, as the box answers for them.
type LogChunk struct {
	OK        bool
	Text      string
	Offset    int64
	State     string
	Reason    string
	Final     bool
	Progress  *engine.JobProgress
	Why       string
	Unreached bool
}

func (c LogChunk) obj() js.Obj {
	if !c.OK {
		o := js.Obj{{K: "ok", V: false}, {K: "why", V: c.Why}}
		if c.Unreached {
			o = append(o, js.KV{K: "unreached", V: true})
		}
		return o
	}
	o := optS(js.Obj{{K: "ok", V: true}, {K: "text", V: c.Text}, {K: "offset", V: c.Offset}, {K: "state", V: c.State}}, "reason", c.Reason)
	o = append(o, js.KV{K: "final", V: c.Final})
	if c.Progress != nil {
		o = append(o, js.KV{K: "progress", V: c.Progress})
	}
	return o
}

func (c LogChunk) MarshalJSON() ([]byte, error) { return c.obj().MarshalJSON() }

// VMRow is a VM of taskbox's, and what it is for, as taskbox vm list shows it.
type VMRow struct {
	Name     string `json:"name"`
	State    string `json:"state"`
	Progress string `json:"progress,omitempty"`
	Pid      int    `json:"pid,omitempty"`
	For      string `json:"for"`
	Item     string `json:"item,omitempty"`
	Service  string `json:"service,omitempty"`
	Since    int64  `json:"since,omitempty"`
}

// Asking is an ask of this Mac's person under way: the change, and the whole-Mac account asked with it.
type Asking struct {
	ID       string          `json:"id"`
	Event    engine.Event    `json:"event"`
	WholeMac *engine.Account `json:"wholeMac,omitempty"`
	At       int64           `json:"at"`
	done     func(Answer)
}

type pidCount struct{ pid, n int }

// Agent is the background process's core.
type Agent struct {
	d     Deps
	l     *Loop
	Model *engine.Model
	Shell *ShellRecord

	watchers map[int]func()
	nextW    int
	Changes  int // counts what the watchers were told of, so they can share one view of each
	stops    []func()
	turning  bool
	Notices  []Notice
	AppOpen  int // Taskbox.app's own watches open now
	// What Taskbox said of its last update check, in memory only.
	UpdateSaid *UpdateSaid
	noticed    int
	// Each open service's tunnel token, in memory only, in the order they came.
	tokens     []idValues
	jobSecrets []idValues
	Started    Started
	restartFor string
	stepped    int64
	looking    map[string]*Future[lookResult]
	failedWhy  map[string]string
	appPids    []pidCount
	asked      *Asking

	Telemetry *Recorder
	Exporter  *Exporter
	Ticker    *Ticker
	Peers     *Peers
}

type idValues struct {
	id string
	v  []string
}

func setValues(list []idValues, id string, v []string) []idValues {
	for i := range list {
		if list[i].id == id {
			list[i].v = v
			return list
		}
	}
	return append(list, idValues{id, v})
}

func dropValues(list []idValues, id string) []idValues {
	return slices.DeleteFunc(list, func(x idValues) bool { return x.id == id })
}

func valueOf(list []idValues, id string) (string, bool) {
	for _, x := range list {
		if x.id == id && len(x.v) > 0 {
			return x.v[0], true
		}
	}
	return "", false
}

type lookResult struct {
	v   any
	err error
}

// New makes the agent; Start loads it.
func New(d Deps) *Agent {
	a := &Agent{d: d, l: d.Loop, watchers: map[int]func(){}, looking: map[string]*Future[lookResult]{}, failedWhy: map[string]string{}}
	a.Ticker = d.Ticker
	if a.Ticker == nil {
		a.Ticker = NewTicker(d.Loop, d.Clock, TurnMs)
	}
	stats := d.Stats
	if stats == nil {
		stats = ReadStats
	}
	app := d.AppStats
	if app == nil {
		app = OtherStats
	}
	a.Telemetry = NewRecorder(d.Clock.Now(), stats, func() *AppNow {
		if len(a.appPids) == 0 {
			return nil
		}
		pid := a.appPids[len(a.appPids)-1].pid
		f, ok := app(pid)
		if !ok {
			return nil
		}
		return &AppNow{Pid: pid, Uptime: f.Uptime, Footprint: f.Footprint}
	})
	fetch := d.OtlpFetch
	if fetch == nil {
		fetch = HTTPFetch(d.Loop)
	}
	a.Exporter = NewExporter(ExporterDeps{
		Loop: d.Loop, Clock: d.Clock, LogFile: d.Paths.Log, Fetch: fetch,
		Endpoint: func() string {
			if a.Model == nil || a.Model.Settings.Export == nil {
				return ""
			}
			return a.Model.Settings.Export.Endpoint
		},
		Snapshot: func() *Snapshot { return a.Telemetry.Snapshot(a.Model, a.Now(), d.Pid) },
		Resource: func() ResourceInfo {
			return ResourceInfo{Version: d.Version, Instance: a.Shell.Instance, Host: d.Hostname, OS: "darwin"}
		},
		Known: a.tokenValues,
	})
	a.Peers = newPeers(a)
	return a
}

func (a *Agent) tokenValues() []string {
	var out []string
	for _, t := range a.tokens {
		out = append(out, t.v...)
	}
	return out
}

// AppWatch counts one of Taskbox.app's watches, by its pid; the newest pid is the one whose memory taskbox reads.
func (a *Agent) AppWatch(pid int) func() {
	i := slices.IndexFunc(a.appPids, func(p pidCount) bool { return p.pid == pid })
	if i >= 0 {
		a.appPids[i].n++
	} else {
		a.appPids = append(a.appPids, pidCount{pid, 1})
	}
	return func() {
		i := slices.IndexFunc(a.appPids, func(p pidCount) bool { return p.pid == pid })
		if i < 0 {
			return
		}
		if a.appPids[i].n--; a.appPids[i].n <= 0 {
			a.appPids = slices.Delete(a.appPids, i, i+1)
		}
	}
}

func (a *Agent) Now() int64              { return a.d.Clock.Now() }
func (a *Agent) Deps() *Deps             { return &a.d }
func (a *Agent) Loop() *Loop             { return a.l }
func (a *Agent) log(msg string)          { a.d.Log(msg, "info", nil) }
func (a *Agent) logAt(msg, level string) { a.d.Log(msg, level, nil) }

// Start loads or creates, then recovery: agent-started lets the engine fail what was interrupted (W14), sweep
// leaked VMs, re-ask for the step removal was in, and take the version that started as the one installed.
func (a *Agent) Start(loop bool) error {
	if err := os.MkdirAll(a.d.Paths.Dir, 0o700); err != nil {
		return err
	}
	got, err := Load(a.d.Paths.State, a.d.Self, a.d.Version, a.Now())
	if err != nil {
		return err
	}
	if got != nil {
		a.Model, a.Shell = got.Model, got.Shell
	} else {
		a.Model, a.Shell = engine.Create(a.d.Self, a.d.Version), FreshShell()
	}
	boot, _ := a.d.Host.Boot()
	crashed := a.Shell.Running && boot != "" && a.Shell.Boot == boot
	var damaged *Damaged
	if got != nil {
		damaged = got.Damaged
	}
	var why string
	switch {
	case damaged != nil && damaged.From == "previous":
		why = copy.Say("started.damaged-previous")
	case damaged != nil:
		why = copy.Say("started.damaged-fresh")
	case got == nil:
		why = copy.Say("started.first")
	case got.Model.Install.Version != a.d.Version:
		why = copy.Say("started.updated", "version", got.Model.Install.Version)
	case crashed:
		why = copy.Say("started.crashed")
	case boot != "" && a.Shell.Boot != boot:
		why = copy.Say("started.boot")
	default:
		why = copy.Say("started.restarted")
	}
	// A start after its own asked-for restart or an update: the last process ended on purpose.
	clean := damaged == nil && got != nil && !crashed && (got.Model.Install.Version != a.d.Version || !(boot != "" && a.Shell.Boot != boot))
	a.Started = Started{At: a.Now(), Why: why, Clean: clean}
	if damaged != nil {
		a.damaged(damaged)
	}
	if crashed {
		a.Shell.Starts = append(a.Shell.Starts, a.Now())
	}
	a.Shell.Starts = slices.DeleteFunc(a.Shell.Starts, func(t int64) bool { return a.Now()-t > engine.RESTARTS_WINDOW_MS })
	if a.Shell.Starts == nil {
		a.Shell.Starts = []int64{}
	}
	a.Shell.Running, a.Shell.Boot = true, boot
	if a.Shell.Instance == "" {
		a.Shell.Instance = uuid()
	}
	if err := a.Persist(a.Model); err != nil {
		return err
	}
	if damaged == nil {
		a.sweepFolders()
	}
	a.observe()
	// What the facts just started begins first, as its effects' microtasks do before observe's await returns in
	// TypeScript: an executor counts what it began as alive.
	a.l.Yield()
	alive := []string{}
	for _, x := range a.d.Executors {
		if got, err := x.Alive(a.ctx()); err == nil {
			alive = append(alive, got...)
		}
	}
	a.Apply(&engine.Event{Type: "agent-started", Version: a.d.Version, Alive: alive})
	if loop {
		a.stepped = a.Now()
		a.stops = append(a.stops,
			a.Ticker.Every(TurnMs, func() { a.wake(); a.l.Go(a.Turn) }),
			a.Ticker.Every(engine.READ_EVERY_MS, func() { a.l.Go(a.Peers.ReadPeers) }),
			a.Exporter.Start(a.Ticker.Every))
	}
	return nil
}

func uuid() string {
	b := make([]byte, 16)
	rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func randomHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// sweepFolders: every folder in items/ with no record, or whose record says its files are gone, goes.
func (a *Agent) sweepFolders() {
	es, err := os.ReadDir(a.d.Paths.Items)
	if err != nil {
		return
	}
	var gone []string
	for _, e := range es {
		id := e.Name()
		if it := a.Model.Items.At(id); it != nil {
			if it.FilesGone {
				gone = append(gone, id)
			}
		} else if a.Model.Services.At(id) == nil {
			gone = append(gone, id)
		}
	}
	for _, id := range gone {
		os.RemoveAll(a.itemDir(id))
	}
	if len(gone) > 0 {
		a.log(copy.Say("agent.folders-swept", "n", len(gone), "ids", strings.Join(gone, ", ")))
	}
}

// Stop is a clean stop (launchd's SIGTERM at logout or shutdown), not a crash.
func (a *Agent) Stop() {
	for _, s := range a.stops {
		s()
	}
	a.stops = nil
	a.Shell.Running = false
	a.Persist(a.Model)
}

func busy(m *engine.Model) bool {
	for i := range m.Items.Values() {
		if engine.IsActive(i.State) {
			return true
		}
	}
	for s := range m.Services.Values() {
		if engine.IsOpenService(s.State) {
			return true
		}
	}
	return m.Warm.Len() > 0
}

// Quit: what runs here ends now, then paired Macs are told this Mac is stopped. Cleanup is waited for at most
// QuitWaitMs; what's left then is put right at the next start.
func (a *Agent) Quit() {
	if !a.Model.Facts.Quitting {
		r := a.Apply(&engine.Event{Type: "quit", By: &engine.By{Machine: a.Model.Self.ID, At: a.Now()}})
		if r.Refused != nil {
			a.logAt(copy.Say("agent.quit-refused", "why", r.Refused.Why), "bug")
		}
		a.log(copy.Say("agent.quitting"))
	}
	for until := a.Now() + QuitWaitMs; busy(a.Model) && a.Now() < until; {
		f, _ := Sleep(a.l, a.d.Clock, 1000)
		f.Wait()
	}
	if busy(a.Model) {
		a.log(copy.Say("agent.quitting-busy"))
	}
	said := engine.Status(a.Model, a.Now())
	said.Stopped = true
	var told []*Future[Sent]
	for _, p := range a.Peers.Paired() {
		told = append(told, Spawn(a.l, func() Sent {
			return a.Peers.Send(p, "announce", js.Obj{{K: "what", V: "stopped"}, {K: "status", V: said}}, "")
		}))
	}
	all := Spawn(a.l, func() struct{} { All(told); return struct{}{} })
	Within(a.l, a.d.Clock, all, QuitTellMs)
}

// Halt ends this process for good, its app being gone: the loops stop, then every executor kills what it runs.
func (a *Agent) Halt(why string) {
	a.Stop()
	var open []string
	for i := range a.Model.Items.Values() {
		if slices.Contains([]string{"starting", "running", "ending"}, i.State) {
			open = append(open, i.ID)
		}
	}
	for s := range a.Model.Services.Values() {
		if slices.Contains([]string{"starting", "live", "closing"}, s.State) {
			open = append(open, s.ID)
		}
	}
	if len(open) > 0 {
		a.log(copy.Say("agent.halting", "why", why, "open", strings.Join(open, ", ")))
	} else {
		a.log(copy.Say("agent.halting-idle", "why", why))
	}
	var fs []*Future[struct{}]
	for _, x := range a.d.Executors {
		fs = append(fs, Spawn(a.l, func() struct{} {
			if err := x.Halt(); err != nil {
				a.logAt(copy.Say("agent.cant-stop", "executor", x.Name(), "why", err.Error()), "bug")
			}
			return struct{}{}
		}))
	}
	All(fs)
}

func (a *Agent) damaged(d *Damaged) {
	files := strings.Join(d.Kept, " and ")
	if d.From == "previous" {
		a.logAt(copy.Say("agent.state-unread", "why", d.Why, "files", files), "error")
		a.Notice(copy.Say("state.damaged-previous", "files", files))
	} else {
		a.logAt(copy.Say("agent.state-unread-fresh", "why", d.Why, "files", files), "error")
		a.Notice(copy.Say("state.damaged-fresh", "files", files))
	}
}

// Apply is the only way the model changes. Saved before any effect runs.
func (a *Agent) Apply(e *engine.Event) engine.Result {
	a.wake()
	r := engine.Step(a.Model, e, a.Now())
	if r.Refused != nil {
		if r.Refused.Bug {
			if r.Refused.From != "" {
				a.logAt(copy.Say("agent.refused-from", "type", e.Type, "from", r.Refused.From, "why", r.Refused.Why), "bug")
			} else {
				a.logAt(copy.Say("agent.refused", "type", e.Type, "why", r.Refused.Why), "bug")
			}
		} else if r.Refused.Late {
			a.log(copy.Say("agent.late", "why", r.Refused.Why))
		}
		return r
	}
	if r.StoredChanged {
		if err := a.Persist(r.Model); err != nil {
			a.logAt(copy.Say("agent.cant-save-log", "why", err.Error()), "bug")
			return engine.Result{Model: a.Model, Effects: []engine.Effect{}, Fired: r.Fired, Refused: &engine.Refusal{Why: copy.Say("agent.cant-save", "why", err.Error()), Bug: true}}
		}
	}
	before := a.Model
	a.Model = r.Model
	for it := range r.Model.Items.Values() {
		was := before.Items.At(it.ID)
		if (was != nil && it.State == was.State) || !(it.State == "running" || engine.IsFinal(it.State)) {
			continue
		}
		a.dropSecrets(it.ID)
		if engine.IsFinal(it.State) {
			a.Telemetry.End(it, a.Now())
		}
	}
	for _, f := range r.Effects {
		a.l.Go(func() { a.run(f) })
	}
	a.tellWatchers()
	return r
}

// wake: a gap past WokeMs since the last step is a sleep (or a clock jump): the engine hears of it first.
func (a *Agent) wake() {
	if a.stepped == 0 {
		return
	}
	gap := a.Now() - a.stepped
	a.stepped = a.Now()
	if gap <= WokeMs {
		return
	}
	slept := gap - TurnMs
	a.log(copy.Say("agent.slept", "secs", js.Round(float64(slept)/1000)))
	a.Apply(&engine.Event{Type: "woke", Slept: float64(slept)})
	a.l.Go(a.Peers.ReadPeers)
}

func (a *Agent) tellWatchers() {
	a.Changes++
	keys := make([]int, 0, len(a.watchers))
	for k := range a.watchers {
		keys = append(keys, k)
	}
	sort.Ints(keys)
	for _, k := range keys {
		if w, ok := a.watchers[k]; ok {
			w()
		}
	}
}

// Notice is a notice for the person: kept for the watch view (the latest NoticesKept), and logged.
func (a *Agent) Notice(text string) {
	a.noticed++
	a.Notices = append(a.Notices, Notice{ID: strconv.FormatInt(a.Now(), 10) + "-" + strconv.Itoa(a.noticed), At: a.Now(), Text: text})
	if n := len(a.Notices) - NoticesKept; n > 0 {
		a.Notices = slices.Delete(a.Notices, 0, n)
	}
	a.d.Notify(text)
	a.tellWatchers()
}

// AskingNow is the ask of this Mac's person under way, if one is.
func (a *Agent) AskingNow() *Asking { return a.asked }

// AskPerson asks this Mac's person, in Taskbox, for a change only they may make; the answer comes with AnswerAsk.
func (a *Agent) AskPerson(event engine.Event, wholeMac *engine.Account) Answer {
	if event.Type != "set-offers" && event.Type != "set-whole-mac" && event.Type != "set-export" || wholeMac != nil && event.Type != "set-offers" {
		return no(copy.Say("person.ask-only-offers"), "bad-request")
	}
	if a.asked != nil {
		a.asked.done(Answer{Why: copy.Say("person.ask-replaced")})
	}
	f := NewFuture[Answer](a.l)
	id := randomHex(8)
	stop := a.l.After(a.d.Clock, AskPersonMs, func() {
		if a.asked != nil && a.asked.ID == id {
			a.asked.done(Answer{Why: copy.Say("person.no-answer", "mac", a.Model.Self.Name)})
		}
	})
	a.asked = &Asking{ID: id, Event: event, WholeMac: wholeMac, At: a.Now(), done: func(ans Answer) {
		stop()
		if a.asked != nil && a.asked.ID == id {
			a.asked = nil
		}
		a.tellWatchers()
		f.Resolve(ans)
	}}
	a.tellWatchers()
	return f.Wait()
}

// AnswerAsk is Taskbox's answer to the ask: the person's proof, which the change is then made with, or why not.
func (a *Agent) AnswerAsk(id string, proof json.RawMessage, why string) Answer {
	q := a.asked
	if q == nil || q.ID != id {
		return Answer{Why: copy.Say("person.ask-gone")}
	}
	var r Answer
	if proof != nil {
		r = a.Local(q.Event, proof, nil, nil)
	} else {
		if why == "" {
			why = copy.Say("person.no-reason")
		}
		r = Answer{Why: copy.Say("person.declined", "why", why)}
	}
	if r.OK && q.WholeMac != nil {
		r = a.Local(engine.Event{Type: "set-whole-mac", Account: q.WholeMac}, proof, nil, nil)
	}
	q.done(r)
	return r
}

func (a *Agent) Persist(m *engine.Model) error { return Save(a.d.Paths.State, m, a.Shell) }

func (a *Agent) View() engine.View { return engine.ViewOf(a.Model, a.Now()) }

// Watch tells f of each change.
func (a *Agent) Watch(f func()) func() {
	a.nextW++
	k := a.nextW
	a.watchers[k] = f
	return func() { delete(a.watchers, k) }
}

// SaidUpdate keeps what Taskbox said of its update check, for about and status, and logs it.
func (a *Agent) SaidUpdate(req map[string]json.RawMessage) Said {
	var state string
	json.Unmarshal(req["state"], &state)
	if !isString(req["state"]) || !slices.Contains(UpdateStates, state) {
		shown := js.String(req["state"])
		if req["state"] == nil {
			shown = "undefined"
		}
		return Said{Why: copy.Say("update.said-unknown", "state", js.Slice(shown, 40))}
	}
	text := func(k string) string {
		var s string
		if isString(req[k]) && json.Unmarshal(req[k], &s) == nil {
			return js.Slice(s, 200)
		}
		return ""
	}
	u := &UpdateSaid{At: a.Now(), State: state, Version: text("version"), Why: strings.TrimRightFunc(text("why"), func(r rune) bool { return r == '.' || unicode.IsSpace(r) })}
	u.Waits = state == "found" && string(req["waits"]) == "true"
	a.UpdateSaid = u
	a.log(copy.Say("update.log", "said", UpdateSaidText(*u, isoStamp(a.Now())[11:16])))
	a.tellWatchers()
	return Said{OK: true}
}

// Local is a person's or agent's command at this Mac. proof: a person's yes, made by Taskbox.app.
func (a *Agent) Local(body engine.Event, proof, payload json.RawMessage, token *string) Answer {
	body.By = &engine.By{Machine: a.Model.Self.ID, At: a.Now()}
	return a.Command(&body, proof, payload, token)
}

// MyPerson is this Mac's person key, as Taskbox.app reads it from its protected keychain.
func (a *Agent) MyPerson() string {
	if a.d.Person == nil {
		return ""
	}
	return a.d.Person()
}

// Handovers: the person key from before rc.6 hands over to this one (handover.ts).
func (a *Agent) Handovers() {
	if a.d.Handover == nil {
		return
	}
	h := a.d.Handover()
	if h == nil {
		return
	}
	paired := a.Peers.Paired()
	if h.State == "due" {
		if len(paired) == 0 {
			a.dropOldKey()
		}
		return
	}
	mine := a.MyPerson()
	if h.State == "made" && mine == "" {
		return
	}
	bad := ""
	if h.State == "made" {
		bad = HandoverProblem(a.Model.Self.Name, h.Old, mine, h.Sig)
	}
	if bad != "" {
		a.logAt(copy.Say("agent.handover-bad", "why", bad), "warn")
	}
	lost := h.State == "lost" || bad != ""
	mark := mine
	if lost {
		mark = "lost"
	}
	if a.Shell.Handover != mark {
		for _, p := range paired {
			if a.Model.Machines.At(p).Handover != "lost" {
				a.Apply(&engine.Event{Type: "handover-due", Peer: p, Lost: lost})
			}
		}
		a.Shell.Handover = mark
		a.Persist(a.Model)
	}
	due := slices.ContainsFunc(paired, func(p string) bool { return a.Model.Machines.At(p).Handover == "due" })
	if lost || !due {
		a.dropOldKey()
	}
}

func (a *Agent) dropOldKey() {
	for _, f := range HandoverFiles {
		os.Remove(filepath.Join(a.d.Paths.Key, f))
	}
	a.Shell.Handover = ""
	a.Persist(a.Model)
	a.log(copy.Say("agent.old-key-gone"))
}

// person: whether a person at by.machine said yes, with Touch ID or the Mac's password there.
func (a *Agent) person(c *engine.Event, proof json.RawMessage) string {
	me := a.Model.Self.ID
	name := engine.NameOf(a.Model, c.By.Machine)
	if c.By.Machine == me && slices.Contains(a.Model.Facts.Failing, "person-key") {
		return copy.Say("person.key-changed", "mac", name)
	}
	var key string
	if c.By.Machine == me {
		key = a.MyPerson()
	} else if p := a.Model.Machines.At(c.By.Machine); p != nil && p.State == "ready" {
		key = p.PersonKey
	}
	return ProofProblem(c, proof, ProofCheck{Box: me, Mac: c.By.Machine, Key: key, Now: a.Now(), BoxName: a.Model.Self.Name, MacName: name})
}

// Command is a command from this Mac or a paired one, checked and stepped.
func (a *Agent) Command(cmd *engine.Event, proof, payload json.RawMessage, token *string) Answer {
	c := *cmd
	by := *c.By
	c.By = &by
	if NeedsPerson(&c) || (c.Type == "set-offers" || c.Type == "set-export") && proof != nil {
		if why := a.person(&c, proof); why != "" {
			if proof == nil {
				return Answer{Why: why, Code: "needs-person", Person: c.Type}
			}
			return Answer{Why: why}
		}
		c.By.Person = true
	}
	if c.Type == "hand-over" {
		if why := HandoverProblem(engine.NameOf(a.Model, c.By.Machine), nilIfEmpty(c.Old), nilIfEmpty(c.New), nilIfEmpty(c.Sig)); why != "" {
			return Answer{Why: why}
		}
		c.By.Person = true
	}
	id := ""
	if c.Type == "submit" && c.Item != nil {
		id = c.Item.ID
	} else if c.Type == "serve" && c.Service != nil {
		id = c.Service.ID
	}
	fresh := id != "" && a.Model.Items.At(id) == nil && a.Model.Services.At(id) == nil
	if c.Type == "serve" && c.Service != nil && c.Service.Token != (token != nil && *token != "") {
		return Answer{Why: copy.Say("agent.token-needed")}
	}
	if c.Type != "serve" && token != nil {
		return Answer{Why: copy.Say("agent.token-only-service")}
	}
	if fresh && payload != nil {
		if why := a.savePayload(id, payload, c.Type == "submit", c.By.Machine); why != "" {
			return Answer{Why: why}
		}
	}
	r := a.Apply(&c)
	if r.Refused != nil {
		if fresh && payload != nil && a.Model.Items.At(id) == nil && a.Model.Services.At(id) == nil {
			os.RemoveAll(a.itemDir(id))
		}
		return Answer{Why: r.Refused.Why, Code: r.Refused.Code}
	}
	if c.Type == "serve" && token != nil && *token != "" {
		a.tokens = setValues(a.tokens, c.Service.ID, []string{*token})
	}
	if fresh && c.Type == "submit" && c.Item.Kind == "host" {
		a.ran(c.By.Machine, c.Item.ID, payload)
	}
	s := engine.Status(a.Model, a.Now())
	return Answer{OK: true, Fired: r.Fired, Status: &s}
}

// nilIfEmpty is a string field as TypeScript holds it: undefined when it wasn't given.
func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ran: host work is a command on this Mac as its account: each one is in the log, and one from another Mac is
// also shown in the menu. Never its command.
func (a *Agent) ran(from, id string, payload json.RawMessage) {
	job := false
	if it := a.Model.Items.At(id); it != nil {
		job = it.Shape != "workspace"
	} else {
		var p struct {
			Command []json.RawMessage `json:"command"`
		}
		job = json.Unmarshal(payload, &p) == nil && len(p.Command) > 0
	}
	mac := engine.NameOf(a.Model, from)
	if from == a.Model.Self.ID {
		mac = copy.Say("words.this-mac")
	}
	id2 := "ran.workspace"
	if job {
		id2 = "ran.job"
	}
	line := copy.Say(id2, "mac", mac, "id", id)
	if from == a.Model.Self.ID {
		a.log(line)
		return
	}
	a.Notice(line)
}

// --- Diagnostics: about, VMs ---

// About is taskbox about: what the agent knows of itself, and what the Mac says, read now; and its JSON, every
// secret cut out.
func (a *Agent) About() (*About, json.RawMessage) {
	i := a.Model.Install
	mac := Unread(false)
	if a.d.About != nil {
		if m, err := a.d.About(); err == nil {
			mac = m
		}
	}
	snap := a.Telemetry.Snapshot(a.Model, a.Now(), a.d.Pid)
	if a.Exporter.Status != nil {
		x := *a.Exporter.Status
		snap.Export = &x
	}
	shares := a.Model.Settings.Offers.Diagnostics
	about := &About{AgentPart: AgentPart{Name: a.Model.Self.Name, Version: a.d.Version, Pid: a.d.Pid, Started: a.Started, Install: InstallPart{i.State, i.Version},
		Updates: &Updates{Open: a.AppOpen > 0, Said: a.UpdateSaid}, Telemetry: snap, Shares: &shares}, MacPart: mac}
	if mac.Memory.VMBudgetGB != nil {
		about.Memory.VMsGB = ptrTo(engine.MemoryGB(a.Model))
	}
	return about, json.RawMessage(a.Secretless(string(js.Marshal(about))))
}

// VMs is every VM of taskbox's here, and what it is for.
func (a *Agent) VMs() []VMRow {
	seen := map[string]VMSeen{}
	for _, x := range a.d.Executors {
		vs, _ := x.VMs()
		for _, v := range vs {
			if _, ok := seen[v.Name]; !ok {
				seen[v.Name] = v
			}
		}
	}
	m := a.Model
	owners := map[string]VMRow{}
	for i := range m.Items.Values() {
		if i.VM != "" && !engine.IsFinal(i.State) {
			since := i.Since
			if i.StartedAt != nil {
				since = *i.StartedAt
			}
			owners[i.VM] = VMRow{For: copy.Say("vms.item", "shape", i.Shape, "id", i.ID, "kind", i.Kind, "from", engine.NameOf(m, i.From), "state", i.State), Item: i.ID, Since: since}
		}
	}
	for v := range m.Services.Values() {
		if _, ok := owners[v.VM]; v.VM != "" && !ok && slices.Contains([]string{"starting", "live", "closing"}, v.State) {
			owners[v.VM] = VMRow{For: copy.Say("vms.service", "id", v.ID, "from", engine.NameOf(m, v.From), "state", v.State), Service: v.ID}
		}
	}
	for w := range m.Warm.Values() {
		if _, ok := owners[w.VM]; !ok {
			id := "vms.runner-linux"
			if w.Kind == "macos" {
				id = "vms.runner-macos"
			}
			owners[w.VM] = VMRow{For: copy.Say(id), Since: w.Since}
		}
	}
	names := map[string]bool{}
	for n := range seen {
		names[n] = true
	}
	for n := range owners {
		names[n] = true
	}
	sorted := make([]string, 0, len(names))
	for n := range names {
		sorted = append(sorted, n)
	}
	sort.Strings(sorted)
	out := make([]VMRow, 0, len(sorted))
	for _, name := range sorted {
		r, ok := owners[name]
		if !ok {
			r = VMRow{For: copy.Say("vms.nothing")}
		}
		r.Name, r.State = name, "expected"
		if v, ok := seen[name]; ok {
			r.State, r.Progress, r.Pid = v.State, v.Progress, v.Pid
		}
		out = append(out, r)
	}
	return out
}

// VMsFor is the VMs a paired Mac sees: its own work's, and those no Mac's work owns.
func (a *Agent) VMsFor(asker string, rows []VMRow) []VMRow {
	if rows == nil {
		rows = a.VMs()
	}
	out := []VMRow{}
	for _, r := range rows {
		theirs := asker
		if r.Item != "" {
			theirs = ""
			if it := a.Model.Items.At(r.Item); it != nil {
				theirs = it.From
			}
		} else if r.Service != "" {
			theirs = ""
			if s := a.Model.Services.At(r.Service); s != nil {
				theirs = s.From
			}
		}
		if theirs == asker {
			out = append(out, r)
		}
	}
	return out
}

// StopVM is taskbox vm stop: the VM goes the way its owner ends. by: the paired Mac that asked; nil: this Mac.
func (a *Agent) StopVM(vm string, by *engine.By) Said {
	me := a.Model.Self.Name
	if !ownVM.MatchString(vm) {
		return Said{Why: copy.Say("vms.not-ours", "vm", vm)}
	}
	rows := a.VMs()
	i := slices.IndexFunc(rows, func(r VMRow) bool { return r.Name == vm })
	if i < 0 {
		id := "vms.none"
		if by != nil {
			id = "vms.none-there"
		}
		return Said{Why: copy.Say(id, "me", me, "vm", vm)}
	}
	row := rows[i]
	if by != nil && !slices.Contains(a.VMsFor(by.Machine, rows), row) {
		return Said{Why: copy.Say("vms.others", "vm", vm, "me", me)}
	}
	who := copy.Say("words.this-mac")
	if by != nil {
		who = engine.NameOf(a.Model, by.Machine)
	}
	as := func(body engine.Event) Answer {
		if by != nil {
			b := *by
			body.By = &b
			return a.Command(&body, nil, nil, nil)
		}
		return a.Local(body, nil, nil, nil)
	}
	var said string
	switch {
	case row.Item != "":
		if r := as(engine.Event{Type: "cancel", ID: row.Item}); !r.OK {
			return Said{Why: copy.Say("vms.cant-cancel", "vm", vm, "id", row.Item, "why", r.Why)}
		}
		said = copy.Say("vms.cancelled", "vm", vm, "id", row.Item)
	case row.Service != "":
		if r := as(engine.Event{Type: "close", ID: row.Service}); !r.OK {
			return Said{Why: copy.Say("vms.cant-close", "vm", vm, "id", row.Service, "why", r.Why)}
		}
		said = copy.Say("vms.closing", "vm", vm, "id", row.Service)
	default:
		e := engine.Effect{Do: "stop-vm", VM: vm, Why: copy.Say("vms.stopped-by", "who", who)}
		a.l.Go(func() { a.run(e) })
		said = copy.Say("vms.stopping", "vm", vm, "for", row.For)
	}
	a.Notice(copy.Say("vms.stopped-notice", "who", who, "vm", vm, "for", row.For))
	return Said{OK: true, Said: said}
}

// OpResult is a diagnostic op's answer from a paired Mac.
type OpResult struct {
	OK        bool
	Body      Body
	Raw       json.RawMessage // Body as it came, keys in order
	Why       string
	Code      string
	Unreached bool
}

var doesID = map[string]string{"about": "does.about", "vm-list": "does.vm-list", "vm-stop": "does.vm-stop", "update": "does.update", "restart": "does.restart", "log-since": "does.log-since", "outputs-got": "does.outputs-got", "items": "does.items", "hand-over": "does.hand-over"}

var olderWords = regexp.MustCompile(`not a taskbox message for this Mac|isn't something .* takes`)

// RemoteOp is one diagnostic op on a paired Mac. kind: the message that carries it, when not the op's own.
func (a *Agent) RemoteOp(peer, op string, body js.Obj, kind string) OpResult {
	if kind == "" {
		kind = op
	}
	p := a.Model.Machines.At(peer)
	if p == nil || p.State != "ready" {
		return OpResult{Why: copy.Say("peer.not-paired-here", "me", a.Model.Self.Name, "peer", engine.NameOf(a.Model, peer)), Code: "not-paired"}
	}
	if ops, ok := a.Peers.Ops[peer]; p.Read != nil && ok && !slices.Contains(ops, op) {
		return a.older(peer, op)
	}
	r := a.Peers.Send(peer, kind, body, "")
	if !r.OK {
		unknown := olderWords.MatchString(r.Why)
		if r.Code != "" {
			unknown = r.Code == "not-for-here" || r.Code == "unknown-request"
		}
		if unknown {
			return a.older(peer, op)
		}
		return OpResult{Why: r.Why, Code: r.Code, Unreached: r.Unreached}
	}
	return OpResult{OK: true, Body: r.Body, Raw: r.Raw}
}

func (a *Agent) older(peer, op string) OpResult {
	v := copy.Say("older.unknown")
	if p := a.Model.Machines.At(peer); p != nil && p.Read != nil && p.Read.Status.Version != "" {
		v = copy.Say("older.version", "version", p.Read.Status.Version)
	}
	return OpResult{Why: copy.Say("older.cant", "peer", engine.NameOf(a.Model, peer), "version", v, "does", copy.Say(doesID[op]))}
}

// Restart is taskbox restart: at once when no work runs, or with now; else at the first turn with none.
func (a *Agent) Restart(by string, now bool) Said {
	restart := a.d.Restart
	if restart == nil {
		return Said{Why: copy.Say("restart.by-hand", "mac", a.Model.Self.Name)}
	}
	who := engine.NameOf(a.Model, by)
	if by == a.Model.Self.ID {
		who = copy.Say("words.this-mac")
	}
	var running []string
	for i := range a.Model.Items.Values() {
		if engine.IsActive(i.State) {
			running = append(running, copy.Say("restart.job", "shape", i.Shape, "id", i.ID))
		}
	}
	for v := range a.Model.Services.Values() {
		if engine.IsOpenService(v.State) {
			running = append(running, copy.Say("restart.service", "id", v.ID))
		}
	}
	them := strings.Join(running, ", ")
	end := copy.Say("restart.end")
	if len(running) > 1 {
		end = copy.Say("restart.end-many")
	}
	if len(running) == 0 || now {
		if len(running) > 0 {
			a.Notice(copy.Say("restart.done-ending", "who", who, "them", them))
		} else {
			a.Notice(copy.Say("restart.done", "who", who))
		}
		a.restartFor = ""
		a.l.After(a.d.Clock, 500, restart) // the answer goes first
		if len(running) > 0 {
			return Said{OK: true, Said: copy.Say("restart.now-ending", "them", them, "end", end)}
		}
		return Said{OK: true, Said: copy.Say("restart.now")}
	}
	a.restartFor = by
	a.Notice(copy.Say("restart.asked", "who", who, "them", them, "end", end))
	if len(running) > 1 {
		return Said{OK: true, Said: copy.Say("restart.later-many", "them", them, "end", end)}
	}
	return Said{OK: true, Said: copy.Say("restart.later", "them", them, "end", end)}
}

// --- Each turn ---

// Turn: facts and a tick.
func (a *Agent) Turn() {
	if a.turning {
		return
	}
	a.turning = true
	defer func() { a.turning = false }()
	a.observe()
	a.Apply(&engine.Event{Type: "tick"})
	if a.restartFor != "" && engine.Idle(a.Model) {
		a.Restart(a.restartFor, true)
	}
	a.tokens = slices.DeleteFunc(a.tokens, func(t idValues) bool {
		s := a.Model.Services.At(t.id)
		return s == nil || s.State != "starting" && s.State != "live"
	})
	for _, f := range DropDamaged(a.d.Paths.Dir, a.Now()) {
		a.log(copy.Say("agent.damaged-deleted", "file", f))
	}
}

// look is one observer's answer, waited for at most ObserveMs: one that hangs is left to finish by itself, and
// isn't asked again until it has answered.
func (a *Agent) look(name string, f func() (any, error)) (any, error) {
	p, ok := a.looking[name]
	if !ok {
		p = Spawn(a.l, func() lookResult {
			v, err := f()
			delete(a.looking, name)
			return lookResult{v, err}
		})
		if !p.Done() {
			a.looking[name] = p
		}
	}
	got, ok := Within(a.l, a.d.Clock, p, ObserveMs)
	if !ok {
		return nil, errors.New(copy.Say("agent.observe-slow", "secs", ObserveMs/1000))
	}
	return got.v, got.err
}

func (a *Agent) failing(name, line string) {
	if line == "" {
		delete(a.failedWhy, name)
		return
	}
	if a.failedWhy[name] == line {
		return
	}
	a.failedWhy[name] = line
	a.logAt(line, "warn")
}

type observed struct {
	vms []engine.VM
	has bool
}

func (a *Agent) observe() {
	var f HostFacts
	if v, err := a.look("facts", func() (any, error) { return a.d.Host.Facts() }); err != nil {
		a.failing("facts", copy.Say("agent.facts-unread", "why", err.Error()))
	} else {
		f = v.(HostFacts)
		a.failing("facts", "")
	}
	vms := []engine.VM{}
	sawVMs := false
	for _, x := range a.d.Executors {
		name := "executor:" + x.Name()
		v, err := a.look(name, func() (any, error) {
			vs, has, err := x.Observe(a.ctx())
			return observed{vs, has}, err
		})
		if err != nil {
			a.failing(name, copy.Say("agent.cant-list", "executor", x.Name(), "why", err.Error()))
			continue
		}
		a.failing(name, "")
		if o := v.(observed); o.has {
			sawVMs = true
			vms = append(vms, o.vms...)
		}
	}
	facts := f.Facts
	if f.Addresses != nil {
		a.Peers.Saw(f.Addresses, f.Names)
	}
	if facts.Network != nil && f.Addresses != nil {
		n := *facts.Network
		n.Peers = map[string]bool{}
		blocked := map[string]int64{}
		for id, at := range a.Shell.Addresses {
			n.Peers[id] = f.Addresses[HostOf(at)]
			if p, ok := a.Peers.Blocked(id); ok {
				blocked[id] = p
			}
		}
		if len(blocked) > 0 {
			n.Blocked = blocked
		}
		facts.Network = &n
	}
	var failing []string
	if facts.Failing != nil {
		failing = slices.Clone(*facts.Failing)
	} else {
		failing = slices.DeleteFunc(slices.Clone(a.Model.Facts.Failing), func(c string) bool { return c == "taskbox-memory" || c == "app-memory" || c == "job-stuck" })
	}
	if failing == nil {
		failing = []string{}
	}
	eng, app := a.Telemetry.MemoryHigh()
	if eng {
		failing = append(failing, "taskbox-memory")
	}
	if app {
		failing = append(failing, "app-memory")
	}
	stuck := StuckJobs(a.Model, a.Now(), func(id string) int64 {
		if st, err := os.Stat(filepath.Join(a.itemDir(id), "log")); err == nil {
			return st.ModTime().UnixMilli()
		}
		return 0
	})
	if len(stuck) > 0 {
		failing = append(failing, "job-stuck")
	}
	if stuck == nil {
		stuck = []string{}
	}
	facts.Failing, facts.Stuck = &failing, &stuck
	if sawVMs {
		facts.VMs = &vms
	}
	facts.Beat = &engine.Beat{Until: a.Now() + BeatMs}
	if r := a.Shell.Starts; len(r) > 0 {
		facts.Restarts = &engine.Restarts{Count: int64(len(r)), Since: r[0]}
	}
	restarting := a.restartFor != "" || a.d.RestartDue != nil && a.d.RestartDue() != ""
	facts.Restarting = &restarting
	a.Apply(&engine.Event{Type: "facts", Facts: &facts})
}

// --- Effects ---

type agentCtx struct{ a *Agent }

func (a *Agent) ctx() ExecutorCtx { return agentCtx{a} }

func (c agentCtx) Now() int64                          { return c.a.Now() }
func (c agentCtx) Item(id string) *engine.Item         { return c.a.Model.Items.At(id) }
func (c agentCtx) Service(id string) *engine.Service   { return c.a.Model.Services.At(id) }
func (c agentCtx) Me() string                          { return c.a.Model.Self.ID }
func (c agentCtx) NameOf(id string) string             { return engine.NameOf(c.a.Model, id) }
func (c agentCtx) Log(msg, level string, attrs js.Obj) { c.a.d.Log(msg, level, attrs) }
func (c agentCtx) Report(f engine.Event)               { c.a.l.Go(func() { c.a.report(&f) }) }
func (c agentCtx) Dir(id string) string {
	d := c.a.itemDir(id)
	os.MkdirAll(d, 0o700)
	return d
}
func (c agentCtx) Payload(id string) json.RawMessage {
	p := c.a.readPayload(id)
	t, ok := valueOf(c.a.tokens, id)
	if p == nil || !ok {
		return p
	}
	o, _ := orderedObject(p)
	o = slices.DeleteFunc(o, func(kv js.KV) bool { return kv.K == "token" })
	return js.Marshal(append(o, js.KV{K: "token", V: t}))
}

// Ctx is what an executor is handed.
func (a *Agent) Ctx() ExecutorCtx { return a.ctx() }

func (a *Agent) report(f *engine.Event) {
	if !slices.Contains(WorkFacts, f.Type) {
		a.logAt(copy.Say("agent.not-work-fact", "type", f.Type), "bug")
		return
	}
	// A job's step names are its own text: any key or token in them is cut out before anyone sees them.
	if f.Type == "item-progress" && f.Progress != nil {
		p := *f.Progress
		p.Steps = slices.Clone(p.Steps)
		for i := range p.Steps {
			p.Steps[i].Name = js.Slice(a.Secretless(p.Steps[i].Name), engine.STEP_NAME_MAX)
		}
		if p.Text != nil && *p.Text != "" {
			t := js.Slice(a.Secretless(*p.Text), engine.STEP_NAME_MAX)
			p.Text = &t
		}
		f.Progress = &p
	}
	a.Apply(f)
}

func (a *Agent) run(e engine.Effect) {
	defer func() {
		if x := recover(); x != nil {
			a.logAt(copy.Say("agent.effect-failed", "effect", e.Do, "why", toString(x)), "bug")
		}
	}()
	err := a.effect(e)
	if err != nil {
		a.logAt(copy.Say("agent.effect-failed", "effect", e.Do, "why", err.Error()), "bug")
	}
}

func (a *Agent) effect(e engine.Effect) error {
	if isWorkEffect(e.Do) {
		return a.work(e)
	}
	apply := func(f engine.Event) { a.l.Go(func() { a.Apply(&f) }) }
	switch e.Do {
	case "log":
		a.log(e.Text)
	case "log-bug":
		a.logAt(copy.Say("agent.engine-bug", "text", e.Text), "bug")
	case "notify":
		a.Notice(e.Text)
	case "show-code":
		peer := engine.NameOf(a.Model, e.Peer)
		if e.Asked {
			a.Notice(copy.Say("pair.code-asked", "peer", peer, "mac", a.Model.Self.Name, "code", engine.Spaced(e.Code)))
		} else {
			a.Notice(copy.Say("pair.code", "peer", peer, "code", engine.Spaced(e.Code)))
		}
	case "announce":
		a.Peers.Announce(e.What)
	case "tell":
		a.Peers.Send(e.Machine, "tell", js.Obj{{K: "id", V: e.ID}, {K: "text", V: e.Text}}, "")
	case "remove-folder":
		return os.RemoveAll(a.itemDir(e.ID))
	case "connect-github":
		if a.d.Connect == nil {
			a.logAt(copy.Say("agent.no-connect"), "bug")
			return nil
		}
		return a.d.Connect(e, apply)
	default:
		return a.d.Lifecycle.Handle(e, apply)
	}
	return nil
}

func (a *Agent) work(e engine.Effect) error {
	for _, x := range a.d.Executors {
		if slices.Contains(x.Handles(), e.Do) && x.Takes(e, a.ctx()) {
			return x.Handle(e, a.ctx())
		}
	}
	// Nothing here runs this kind: say so at once rather than leave it to its lease.
	switch e.Do {
	case "start-item":
		a.report(&engine.Event{Type: "item-start-failed", ID: e.ID, Reason: "prestart"})
	case "clean-up":
		a.report(&engine.Event{Type: "cleaned-up", ID: e.ID})
	case "start-service":
		a.report(&engine.Event{Type: "service-start-failed", ID: e.ID, Reason: copy.Say("agent.no-services")})
	case "close-service":
		a.report(&engine.Event{Type: "service-closed", ID: e.ID})
	default:
		a.logAt(copy.Say("agent.no-taker", "effect", e.Do), "bug")
	}
	return nil
}

func (a *Agent) itemDir(id string) string { return filepath.Join(a.d.Paths.Items, id) }

// ItemDir is an item's own folder.
func (a *Agent) ItemDir(id string) string { return a.itemDir(id) }

// savePayload keeps the order, and the code's archive when it names one: the bytes that Mac sent ahead,
// checked as they came, moved into the item's own folder. A job never names a path.
func (a *Agent) savePayload(id string, p json.RawMessage, job bool, from string) string {
	o, ok := orderedObject(p)
	text := string(js.Marshal(rawObj(o)))
	if !ok || js.Len(text) > PayloadMax {
		return copy.Say("submit.payload", "max", PayloadMax/1024)
	}
	if !itemID.MatchString(id) {
		return copy.Say("item.bad-id")
	}
	fields := map[string]json.RawMessage{}
	for _, kv := range o {
		fields[kv.K] = kv.V.(json.RawMessage)
	}
	staged := ""
	if src, has := fields["source"]; job && has {
		var s map[string]json.RawMessage
		if json.Unmarshal(src, &s) != nil || s == nil || ArchiveProblem(s["size"], s["sha256"]) != "" {
			return copy.Say("submit.source")
		}
		var sha string
		var size float64
		json.Unmarshal(s["sha256"], &sha)
		json.Unmarshal(s["size"], &size)
		staged = a.staged(from, sha)
		st, err := os.Stat(staged)
		if err != nil || float64(st.Size()) != size {
			return copy.Say("submit.no-archive", "from", from)
		}
	}
	os.MkdirAll(a.itemDir(id), 0o700)
	if staged != "" {
		os.Rename(staged, filepath.Join(a.itemDir(id), SourceFile))
	}
	os.WriteFile(filepath.Join(a.itemDir(id), "payload.json"), []byte(text), 0o600)
	var held map[string]json.RawMessage
	if json.Unmarshal(fields["secrets"], &held) == nil && held != nil {
		var vs []string
		ho, _ := orderedObject(fields["secrets"])
		for _, kv := range ho {
			var s string
			if r := kv.V.(json.RawMessage); isString(r) && json.Unmarshal(r, &s) == nil {
				vs = append(vs, s)
			}
		}
		a.jobSecrets = setValues(a.jobSecrets, id, vs)
	}
	return ""
}

// rawObj marshals an ordered object of raw values as JavaScript would, whitespace gone.
func rawObj(o js.Obj) js.Obj {
	out := make(js.Obj, len(o))
	for i, kv := range o {
		r := kv.V.(json.RawMessage)
		var v any
		json.Unmarshal(r, &v)
		out[i] = js.KV{K: kv.K, V: compact(r)}
	}
	return out
}

func compact(r json.RawMessage) json.RawMessage {
	var v any
	if json.Unmarshal(r, &v) != nil {
		return r
	}
	if o, ok := orderedObject(r); ok {
		return js.Marshal(rawObj(o))
	}
	if arr, ok := v.([]any); ok {
		var items []json.RawMessage
		json.Unmarshal(r, &items)
		out := make([]json.RawMessage, len(arr))
		for i := range items {
			out[i] = compact(items[i])
		}
		return js.Marshal(out)
	}
	return js.Marshal(v)
}

// --- Bytes: code in, logs and outputs out ---

func (a *Agent) staged(from, sha string) string {
	return filepath.Join(a.d.Paths.Dir, "uploads", from, sha+".tar")
}

// Incoming is somewhere for a Mac's code to stream to, or why not.
func (a *Agent) Incoming(from string, size, sha json.RawMessage) (*Incoming, string) {
	if why := ArchiveProblem(size, sha); why != "" {
		return nil, why
	}
	Sweep(filepath.Join(a.d.Paths.Dir, "uploads"), a.Now(), 1)
	var s string
	var n float64
	json.Unmarshal(sha, &s)
	json.Unmarshal(size, &n)
	file := a.staged(from, s)
	peerName := ""
	if from != a.Model.Self.ID {
		peerName = engine.NameOf(a.Model, from)
	}
	if why := StagingProblem(file, int64(n), a.Model.Self.Name, peerName, nil); why != "" {
		return nil, why
	}
	in, err := NewIncoming(file, int64(n), s)
	if err != nil {
		return nil, err.Error()
	}
	return in, ""
}

// Forward sends code staged here for a job on a paired Mac on there, then drops it here.
func (a *Agent) Forward(peer, sha string, size int64) OpResult {
	file := a.staged(a.Model.Self.ID, sha)
	defer os.Remove(file)
	name := engine.NameOf(a.Model, peer)
	address := a.Shell.Addresses[peer]
	if p := a.Model.Machines.At(peer); address == "" || p == nil || p.State != "ready" {
		return OpResult{Why: copy.Say("peer.not-paired-here", "me", a.Model.Self.Name, "peer", name), Code: "not-paired"}
	}
	env, err := a.seal("upload", peer, js.Obj{{K: "size", V: size}, {K: "sha256", V: sha}})
	if err != nil {
		return OpResult{Why: err.Error()}
	}
	raw, err := a.d.Transport.Upload(address, env, file, BytesMs(size), a.Shell.Certs[peer])
	if err != nil {
		return OpResult{Unreached: true, Why: copy.Say("submit.not-taken", "peer", name, "why", UnreachedWhy(name, err, false))}
	}
	r := a.Peers.AnswerOf(peer, env, raw)
	if !r.OK {
		return r
	}
	return OpResult{OK: true}
}

// readable: who may read an item's log and outputs.
func (a *Agent) readable(id, asker string) string {
	it := a.Model.Items.At(id)
	me := a.Model.Self.ID
	if it == nil || asker != me && (it.From != asker || it.Github) {
		return copy.Say("item.not-held", "me", a.Model.Self.Name, "id", id, "asker", engine.NameOf(a.Model, asker))
	}
	if it.Private && (it.From != asker || it.Github) {
		stop := ""
		if !engine.IsFinal(it.State) {
			stop = " " + copy.Say("item.stop-it", "id", id)
		}
		if it.Github {
			return copy.Say("item.private-github", "id", id) + stop
		}
		return copy.Say("item.private-other", "id", id, "from", engine.NameOf(a.Model, it.From)) + stop
	}
	return ""
}

func filesGone(it *engine.Item) string {
	kept := "files.kept"
	if it.Private {
		kept = "files.kept-private"
	}
	return copy.Say("job.files-gone", "id", it.ID, "kept", copy.Say(kept))
}

func sizeOf(f string) int64 {
	if st, err := os.Stat(f); err == nil {
		return st.Size()
	}
	return 0
}

var marks = regexp.MustCompile("(?m)^[\u0002\u0003]")

// PlainLog is a host item's log without its stream marks (work/folder.ts).
func PlainLog(text string) string { return marks.ReplaceAllString(text, "") }

// LogOf is an item's log from offset, and where it stands. streams: stderr lines keep their mark.
func (a *Agent) LogOf(id string, offset float64, asker string, streams bool) LogChunk {
	if asker == "" {
		asker = a.Model.Self.ID
	}
	if no := a.readable(id, asker); no != "" {
		return LogChunk{Why: no}
	}
	it := a.Model.Items.At(id)
	log := filepath.Join(a.itemDir(id), "log")
	from := int64(0)
	if js.IsInteger(offset) && offset >= 0 && offset <= 1<<53-1 {
		from = int64(offset)
	}
	if it.FilesGone && from == 0 {
		return LogChunk{Why: filesGone(it)}
	}
	size := sizeOf(log)
	text, end := ChunkOf(log, from, 0)
	// A private job's log goes once the Mac that sent it has read it to its end, after the job ended.
	if it.Private && engine.IsFinal(it.State) && from <= size && end >= size {
		os.Remove(log)
	}
	if !streams {
		text = PlainLog(text)
	}
	return LogChunk{OK: true, Text: text, Offset: end, State: it.State, Reason: it.Reason, Final: engine.IsFinal(it.State), Progress: it.Progress}
}

// Log growth, as the executors write: what a waiting read listens for (work/folder.ts onLog).
var (
	logWaiters = map[string]map[int]func(){}
	logNext    int
)

// OnLog tells f each time log is written, until the returned stop.
func OnLog(log string, f func()) func() {
	if onLogHook != nil {
		onLogHook(log)
	}
	logNext++
	k := logNext
	if logWaiters[log] == nil {
		logWaiters[log] = map[int]func(){}
	}
	logWaiters[log][k] = f
	return func() {
		delete(logWaiters[log], k)
		if len(logWaiters[log]) == 0 {
			delete(logWaiters, log)
		}
	}
}

// LogWritten is said, holding the loop, by whatever appends to an item's log.
// onLogHook: the tests' bridge hears of each log waited on, as the lines are written in the test's process.
var onLogHook func(log string)

func LogWritten(log string) {
	for _, f := range logWaiters[log] {
		f()
	}
}

// LogWhen is LogOf, but a read with nothing new and the item not ended waits, at most wait ms (no more than
// LOG_WAIT_MS), until its log grows or its state changes.
func (a *Agent) LogWhen(id string, offset float64, asker string, streams bool, wait float64) LogChunk {
	first := a.LogOf(id, offset, asker, streams)
	if !first.OK || first.Text != "" || first.Final || !(wait > 0) {
		return first
	}
	log := filepath.Join(a.itemDir(id), "log")
	done := NewFuture[struct{}](a.l)
	var stops []func()
	end := func() {
		for _, s := range stops {
			s()
		}
		done.Resolve(struct{}{})
	}
	stops = append(stops, a.l.After(a.d.Clock, int64(min(wait, float64(engine.LOG_WAIT_MS))), end))
	if offset <= float64(sizeOf(log)) {
		stops = append(stops, OnLog(log, end))
	}
	stops = append(stops, a.Watch(func() {
		if it := a.Model.Items.At(id); it == nil || it.State != first.State {
			end()
		}
	}))
	done.Wait()
	return a.LogOf(id, offset, asker, streams)
}

// Outputs is an item's outputs archive here, or why there is none.
type Outputs struct {
	OK        bool
	File      string
	Private   bool
	Why       string
	Code      string
	Unreached bool
}

func (o Outputs) MarshalJSON() ([]byte, error) {
	if o.OK {
		x := js.Obj{{K: "ok", V: true}, {K: "file", V: o.File}}
		if o.Private {
			x = append(x, js.KV{K: "private", V: true})
		}
		return x.MarshalJSON()
	}
	x := optS(js.Obj{{K: "ok", V: false}, {K: "why", V: o.Why}}, "code", o.Code)
	if o.Unreached {
		x = append(x, js.KV{K: "unreached", V: true})
	}
	return x.MarshalJSON()
}

// OutputsOf is the item's outputs archive here, or why there is none.
func (a *Agent) OutputsOf(id, asker string) Outputs {
	if asker == "" {
		asker = a.Model.Self.ID
	}
	if no := a.readable(id, asker); no != "" {
		return Outputs{Why: no}
	}
	it := a.Model.Items.At(id)
	file := filepath.Join(a.itemDir(id), "outputs.tar")
	if _, err := os.Stat(file); err == nil {
		return Outputs{OK: true, File: file, Private: it.Private}
	}
	switch {
	case !engine.IsFinal(it.State):
		return Outputs{Why: copy.Say("outputs.not-yet", "id", id, "state", it.State)}
	case it.FilesGone:
		return Outputs{Why: filesGone(it)}
	case it.Private:
		return Outputs{Why: copy.Say("outputs.private-gone", "id", id, "mac", a.Model.Self.Name)}
	}
	return Outputs{Why: copy.Say("outputs.none", "id", id)}
}

// LiveSecrets are the secret values this Mac holds now: each open service's tunnel token, and each job's secrets
// while its order holds them.
func (a *Agent) LiveSecrets() []string {
	out := a.tokenValues()
	for _, s := range a.jobSecrets {
		out = append(out, s.v...)
	}
	return out
}

// Secretless is text with every key and token cut out, the live ones included.
func (a *Agent) Secretless(text string) string { return Scrub(text, a.LiveSecrets()) }

// OwnLog is this Mac's log, any secret cut out; as a person reads it, or each line JSON.
func (a *Agent) OwnLog(want LogWant, asJSON bool) LogRead {
	r := ReadLog(a.d.Paths.Log, want, a.LiveSecrets())
	r.Text = LogLines(r.Text, asJSON)
	return r
}

// PeerLogRead is a paired Mac's own log, or why not.
type PeerLogRead struct {
	OK bool
	LogRead
	Why, Code string
}

// PeerLog is a paired Mac's own log, if it shares it.
func (a *Agent) PeerLog(peer string, want LogWant, asJSON bool) PeerLogRead {
	var r OpResult
	if want.Lines != nil {
		s := a.Peers.Send(peer, "read-log", js.Obj{{K: "offset", V: 0}, {K: "lines", V: *want.Lines}, {K: "json", V: true}}, "")
		r = OpResult{OK: s.OK, Body: s.Body, Why: s.Why, Code: s.Code}
	} else if want.Since != nil {
		r = a.RemoteOp(peer, "log-since", js.Obj{{K: "since", V: *want.Since}, {K: "json", V: true}}, "read-log")
	} else {
		r = a.RemoteOp(peer, "log-since", js.Obj{{K: "offset", V: *want.Offset}, {K: "follow", V: true}, {K: "json", V: true}}, "read-log")
	}
	if !r.OK {
		return PeerLogRead{Why: r.Why, Code: r.Code}
	}
	end, isNum := r.Body.Num("end")
	if want.Lines == nil && !isNum {
		o := a.older(peer, "log-since")
		return PeerLogRead{Why: o.Why}
	}
	tail := ""
	if raw, ok := r.Body["tail"]; ok && string(raw) != "null" {
		tail = js.String(raw)
	}
	return PeerLogRead{OK: true, LogRead: LogRead{Text: LogLines(tail, asJSON), End: int64(end), Cut: string(r.Body["cut"]) == "true"}}
}

// RemoteLog is a paired Mac's item log; wait: the other Mac holds a read with nothing new.
func (a *Agent) RemoteLog(peer, id string, offset float64, streams bool, wait float64) LogChunk {
	body := js.Obj{{K: "id", V: id}, {K: "offset", V: offset}}
	if streams {
		body = append(body, js.KV{K: "streams", V: true})
	}
	if wait > 0 {
		body = append(body, js.KV{K: "wait", V: wait})
	}
	s := a.Peers.Send(peer, "read-log", body, "")
	if !s.OK {
		return LogChunk{Why: s.Why, Unreached: s.Unreached}
	}
	b := s.Body
	text, tok := b.Str("text")
	off, ook := b.Num("offset")
	state, sok := b.Str("state")
	if !tok || !ook || !sok {
		return LogChunk{Why: copy.Say("log.unreadable", "peer", engine.NameOf(a.Model, peer))}
	}
	c := LogChunk{OK: true, Text: text, Offset: int64(off), State: state, Final: string(b["final"]) == "true"}
	c.Reason, _ = b.Str("reason")
	// A checklist taskbox can't read is left out: an older Mac sends none.
	if raw := b["progress"]; len(raw) > 0 && raw[0] == '{' {
		var p engine.JobProgress
		if json.Unmarshal(raw, &p) == nil && engine.ProgressProblem(&p) == "" {
			c.Progress = &p
		}
	}
	return c
}

// OutputsGot: the sender has a private job's outputs where it asked for them; they leave this Mac.
func (a *Agent) OutputsGot(id, asker string) Said {
	if asker == "" {
		asker = a.Model.Self.ID
	}
	if no := a.readable(id, asker); no != "" {
		return Said{Why: no}
	}
	if it := a.Model.Items.At(id); it.Private && engine.IsFinal(it.State) {
		os.Remove(filepath.Join(a.itemDir(id), "outputs.tar"))
	}
	return Said{OK: true}
}

// FetchOutputs fetches a paired Mac's item outputs into this Mac's folder, checked against the size and hash it signed.
func (a *Agent) FetchOutputs(peer, id string) Outputs {
	address := a.Shell.Addresses[peer]
	name := engine.NameOf(a.Model, peer)
	if p := a.Model.Machines.At(peer); address == "" || p == nil || p.State != "ready" {
		return Outputs{Why: copy.Say("peer.not-paired-here", "me", a.Model.Self.Name, "peer", name), Code: "not-paired"}
	}
	dir := filepath.Join(a.d.Paths.Dir, "fetched")
	Sweep(dir, a.Now(), 0)
	os.MkdirAll(dir, 0o700)
	file := filepath.Join(dir, peer+"-"+id+".tar")
	env, err := a.seal("outputs", peer, js.Obj{{K: "id", V: id}})
	if err != nil {
		return Outputs{Why: err.Error()}
	}
	raw, err := a.d.Transport.Download(address, env, file, BytesMs(2*(1<<30)), a.Shell.Certs[peer])
	if err != nil {
		os.Remove(file)
		return Outputs{Unreached: true, Why: copy.Say("outputs.not-sent", "peer", name, "id", id, "why", UnreachedWhy(name, err, false))}
	}
	r := a.Peers.AnswerOf(peer, env, raw)
	if !r.OK {
		os.Remove(file)
		return Outputs{Why: r.Why, Code: r.Code}
	}
	size, sha, err := Await(a.l, func() hashed { n, h, err := HashFile(file); return hashed{n, h, err} }).get()
	wantSize, _ := r.Body.Num("size")
	wantSha, _ := r.Body.Str("sha256")
	if err != nil || float64(size) != wantSize || sha != wantSha {
		os.Remove(file)
		return Outputs{Why: copy.Say("outputs.mismatch", "id", id, "peer", name)}
	}
	return Outputs{OK: true, File: file, Private: string(r.Body["private"]) == "true"}
}

type hashed struct {
	n   int64
	h   string
	err error
}

func (h hashed) get() (int64, string, error) { return h.n, h.h, h.err }

// dropSecrets: once the work runs, or ends without running, its secrets leave the disk. A private item's
// command and variables go with them.
func (a *Agent) dropSecrets(id string) {
	a.jobSecrets = dropValues(a.jobSecrets, id)
	p := a.readPayload(id)
	if p == nil {
		return
	}
	o, _ := orderedObject(p)
	get := func(k string) json.RawMessage {
		for _, kv := range o {
			if kv.K == k {
				return kv.V.(json.RawMessage)
			}
		}
		return nil
	}
	priv := false
	if it := a.Model.Items.At(id); it != nil {
		priv = it.Private
	}
	var cmd []json.RawMessage
	hasCmd := json.Unmarshal(get("command"), &cmd) == nil && len(cmd) > 0
	if get("secrets") == nil && !(priv && (hasCmd || get("env") != nil)) {
		return
	}
	var kept js.Obj
	for _, kv := range o {
		switch {
		case kv.K == "secrets":
		case priv && kv.K == "env":
		case priv && kv.K == "command":
			kept = append(kept, js.KV{K: "command", V: []string{}})
		default:
			kept = append(kept, kv)
		}
	}
	if priv && get("command") == nil {
		kept = append(kept, js.KV{K: "command", V: []string{}})
	}
	if err := os.WriteFile(filepath.Join(a.itemDir(id), "payload.json"), js.Marshal(kept), 0o600); err != nil {
		a.logAt(copy.Say("agent.secrets-left", "id", id, "why", err.Error()), "bug")
	}
}

func (a *Agent) readPayload(id string) json.RawMessage {
	b, err := os.ReadFile(filepath.Join(a.itemDir(id), "payload.json"))
	if err != nil || !json.Valid(b) {
		return nil
	}
	return b
}

// Fact is a fact the CLI's setup reports (the account, a step), like any other event.
func (a *Agent) Fact(f *engine.Event) Answer {
	r := a.Apply(f)
	if r.Refused != nil {
		return Answer{Why: r.Refused.Why}
	}
	return Answer{OK: true, Fired: r.Fired}
}

// seal signs a message from this Mac to peer.
func (a *Agent) seal(kind, to string, body any) (Envelope, error) {
	return a.signWith(Out{Kind: kind, To: to, Body: body})
}

func optS(o js.Obj, k, v string) js.Obj {
	if v != "" {
		return append(o, js.KV{K: k, V: v})
	}
	return o
}
