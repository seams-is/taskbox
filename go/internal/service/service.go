// Package service is the background process put together (service.ts): the agent, the local socket for the CLI
// and Taskbox.app, and the port for other Macs. RunAgent is what the LaunchAgent starts (taskbox agent run).
package service

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/host"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/shell"
)

// RestartExit: launchd starts the agent again only after an exit that isn't 0 (KeepAlive: SuccessfulExit false):
// a crash, or this, when it restarts on purpose. 0 is a stop that lasts.
const RestartExit = 75

const (
	macHelloMs = 3_000 // each listed Mac's hello: the sheet refreshes, so a slow one just shows next time
	macsWaitMs = 4_000 // a macs read's hellos, in all
)

// FromAppOnly is the requests only Taskbox.app sends: a person's yes (a proof), its answer to an ask from the command
// line, and how its update check went. The socket takes them only from Taskbox.app, by code signature.
func FromAppOnly(req shell.Req) bool {
	_, proof := req["proof"]
	op := req.Str("op")
	return proof || op == "answer-ask" || op == "update-said"
}

// Conn is one request's connection, as the handler answers it (shell.Conn, or a test's).
type Conn interface {
	Write(v any)
	End()
	Take() io.Reader
	Peer() *shell.Peer
}

// Handler answers one request; it returns what to call when the connection closes (a watch), or nil.
type Handler func(req shell.Req, c Conn) (onClose func())

// Restarter is the installed app's restart, as the socket shows it: the version it restarts on, "" for none.
type Restarter interface{ RestartDue() string }

// Shell is what the socket's ops share for one agent: its host, binding, and setup's passes.
type Shell struct {
	a       *agent.Agent
	host    host.Setup
	onLoop  bool // the host answers holding the loop (a test's bridge); else its calls go off it
	b       Binding
	version string
	u       Restarter
	quit    func()
	hello   func(address string) *agent.Future[*Hello]
	watched *watchedView

	passLast *agent.Future[struct{}]
	passOpen int
	busy     map[string]*agent.Future[struct{}]
	tried    map[string]int64
	blips    int
}

type watchedView struct {
	n    int
	v    js.Obj
	text string
}

// OnLoop is a host whose calls are answered holding the loop: a test's bridge.
type OnLoop interface{ OnLoop() }

// onHost calls the host: off the loop for a real one, which may block on programs and the network.
func onHost[T any](s *Shell, f func() T) T {
	if s.onLoop {
		return f()
	}
	return agent.Await(s.a.Loop(), f)
}

func onHost2[T any](s *Shell, f func() (T, string)) (T, string) {
	type two struct {
		v   T
		why string
	}
	r := onHost(s, func() two { v, w := f(); return two{v, w} })
	return r.v, r.why
}

// github reads GitHub's need through the host; its progress comes back on the loop.
func (s *Shell) github(progress func(detail string)) host.Need {
	if s.onLoop {
		return s.host.Github(progress)
	}
	l := s.a.Loop()
	return agent.Await(l, func() host.Need {
		return s.host.Github(func(d string) { l.Run(func() { progress(d) }) })
	})
}

// NewShell is the socket's side of one agent. u, quit: nil for none.
func NewShell(a *agent.Agent, h host.Setup, b Binding, version string, u Restarter, quit func()) *Shell {
	s := &Shell{a: a, host: h, b: b, version: version, u: u, quit: quit, busy: map[string]*agent.Future[struct{}]{}, tried: map[string]int64{}}
	_, s.onLoop = h.(OnLoop)
	d := a.Deps()
	s.hello = keptHello(a.Loop(), func(address string) *Hello {
		raw, err := d.Transport.Hello(address, macHelloMs, nil)
		if err != nil {
			return nil
		}
		b := agent.BodyOf(raw)
		if n, ok := b.Num("taskbox"); !ok || n != 1 {
			return nil
		}
		var h Hello
		json.Unmarshal(b["name"], &h.Name)
		json.Unmarshal(b["install"], &h.Install)
		return &h
	}, a.Now)
	if s.quit == nil {
		s.quit = func() {}
	}
	return s
}

func (s *Shell) restartDue() string {
	if s.u == nil {
		return ""
	}
	return s.u.RestartDue()
}

// onOf is the machine a request names (on: an id or a name), "" for this one; why: none such, or two by that name.
func (s *Shell) onOf(raw json.RawMessage) (on, why string) {
	var t string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &t) != nil {
		return "", ""
	}
	id, _, why := Resolve(s.a.Model, t)
	if why != "" {
		return "", why
	}
	if id == s.a.Model.Self.ID {
		return "", ""
	}
	return id, ""
}

// peerByID: a command naming a machine here by name names it by id: the one not released with that name.
func (s *Shell) peerByID(raw json.RawMessage) json.RawMessage {
	o, ok := agent.OrderedObject(raw)
	if !ok {
		return raw
	}
	for i, kv := range o {
		if kv.K != "peer" {
			continue
		}
		var name string
		if json.Unmarshal(kv.V.(json.RawMessage), &name) != nil || s.a.Model.Machines.Has(name) {
			return raw
		}
		var hits []*engine.Machine
		for p := range s.a.Model.Machines.Values() {
			if p.State != "released" && strings.EqualFold(p.Name, name) {
				hits = append(hits, p)
			}
		}
		if len(hits) != 1 {
			return raw
		}
		o[i].V = hits[0].ID
		return js.Marshal(o)
	}
	return raw
}

// namesOf is each machine's name by its id: this one's, each paired one's, and those their reads name.
func (s *Shell) namesOf() map[string]string {
	m := s.a.Model
	names := map[string]string{}
	for p := range m.Machines.Values() {
		if p.Read != nil {
			for k, v := range p.Read.Status.Names {
				names[k] = v
			}
		}
	}
	for p := range m.Machines.Values() {
		names[p.ID] = p.Name
	}
	names[m.Self.ID] = m.Self.Name
	return names
}

// itemRow is one open or recent item as the view gives it.
type itemRow struct {
	ID      string   `json:"id"`
	State   string   `json:"state"`
	Kind    string   `json:"kind"`
	Shape   string   `json:"shape"`
	From    string   `json:"from"`
	Since   int64    `json:"since"`
	Reason  string   `json:"reason,omitempty"`
	Step    string   `json:"step,omitempty"`
	N       *int64   `json:"n,omitempty"`
	Percent *float64 `json:"percent,omitempty"`
	Text    string   `json:"text,omitempty"`
	Private bool     `json:"private,omitempty"`
}

type githubView struct {
	State  string  `json:"state"`
	Detail *string `json:"detail,omitempty"`
	Org    string  `json:"org,omitempty"`
}

// ordered is a map's keys in insertion order as JSON.parse would keep them: JavaScript writes integer-like keys
// first, ascending, then the rest in insertion order.
type ordered = engine.Map[any]

func (s *Shell) viewOf() js.Obj {
	a := s.a
	m := a.Model
	now := a.Now()
	shown, older := engine.ShownItems(m, now)
	items := make([]itemRow, 0, len(shown))
	for _, i := range shown {
		p := engine.ProgressOf(i)
		items = append(items, itemRow{ID: i.ID, State: i.State, Kind: i.Kind, Shape: i.Shape, From: i.From, Since: i.Since, Reason: engine.WaitingFor(m, i, now), Step: p.Step, N: p.N, Percent: p.Percent, Text: p.Text, Private: i.Private})
	}
	var generations, peerItems, peerOlder, peerServices ordered
	for p := range m.Machines.Values() {
		if p.Read == nil {
			continue
		}
		generations.Set(p.ID, p.Read.Status.Generation)
		its := p.Read.Status.Items
		if its == nil {
			its = []engine.StatusItem{}
		}
		peerItems.Set(p.ID, its)
		if p.Read.Status.Older != 0 {
			peerOlder.Set(p.ID, p.Read.Status.Older)
		}
		sv := p.Read.Status.Services
		if sv == nil {
			sv = []engine.StatusService{}
		}
		peerServices.Set(p.ID, sv)
	}
	services := engine.Status(m, now).Services
	if services == nil {
		services = []engine.StatusService{}
	}
	g := m.Settings.Needs.Github
	o := js.Obj{
		{K: "ok", V: true}, {K: "id", V: m.Self.ID}, {K: "name", V: m.Self.Name}, {K: "names", V: s.namesOf()}, {K: "view", V: a.View()},
		{K: "install", V: m.Install.State}, {K: "version", V: m.Install.Version}, {K: "generation", V: m.Admission.Generation},
		{K: "generations", V: generations}, {K: "pairing", V: a.Peers.Pairing()}, {K: "items", V: items},
	}
	if older != 0 {
		o = append(o, js.KV{K: "older", V: older})
	}
	o = append(o, js.KV{K: "peerItems", V: peerItems}, js.KV{K: "peerOlder", V: peerOlder}, js.KV{K: "services", V: services}, js.KV{K: "peerServices", V: peerServices})
	if m.Install.State == "setting-up" {
		o = append(o, js.KV{K: "steps", V: Steps(a)})
	}
	notices := a.Notices
	if notices == nil {
		notices = []agent.Notice{}
	}
	o = append(o, js.KV{K: "notices", V: notices}, js.KV{K: "offers", V: m.Settings.Offers}, js.KV{K: "caps", V: m.Settings.Caps}, js.KV{K: "github", V: githubView{g.State, g.Detail, g.Org}})
	if k := a.AskingNow(); k != nil {
		o = append(o, js.KV{K: "asking", V: k})
	}
	if m.Facts.Quitting {
		o = append(o, js.KV{K: "quitting", V: true})
	}
	if due := s.restartDue(); due != "" {
		o = append(o, js.KV{K: "restartDue", V: due})
	}
	if a.UpdateSaid != nil && a.UpdateSaid.State == "failed" {
		o = append(o, js.KV{K: "updateFailed", V: a.UpdateSaid})
	}
	return o
}

// set puts k in o: in place when it is there, else at the end ({...o, k: v}).
func set(o js.Obj, k string, v any) js.Obj {
	for i := range o {
		if o[i].K == k {
			o[i].V = v
			return o
		}
	}
	return append(o, js.KV{K: k, V: v})
}

func num(r shell.Req, k string, def float64) float64 { return agent.Body(r).Number(k, def) }

func isTrue(r shell.Req, k string) bool { return string(r[k]) == "true" }

// Handler is the local socket's handler for one agent.
func (s *Shell) Handler() Handler {
	return func(req shell.Req, c Conn) func() {
		var onClose func()
		var broke any
		s.a.Loop().Run(func() {
			defer func() { broke = recover() }()
			onClose = s.handle(req, c)
		})
		// A request that broke is answered with the bug by the socket (shell.Listen), not left waiting.
		if broke != nil {
			panic(broke)
		}
		return onClose
	}
}

// handle answers one request, holding the loop.
func (s *Shell) handle(req shell.Req, c Conn) func() {
	a := s.a
	// Every answer says which version of the agent gave it, and the version this one restarts on.
	write := func(v any) {
		raw := js.Marshal(v)
		o, ok := agent.OrderedObject(raw)
		if !ok {
			c.Write(json.RawMessage(raw))
			return
		}
		o = set(o, "agent", s.version)
		if due := s.restartDue(); due != "" {
			o = set(o, "restartDue", due)
		}
		c.Write(o)
	}
	done := func(v any) func() { write(v); c.End(); return nil }
	var proof json.RawMessage
	if r := req["proof"]; len(r) > 0 && r[0] == '{' {
		proof = r
	}
	switch req.Str("op") {
	case "view":
		return done(s.viewOf())
	case "watch":
		// A line each time what it shows changes; every watcher shares one view of each change.
		shown := ""
		send := func(fresh bool) {
			if fresh || s.watched == nil || s.watched.n != a.Changes {
				v := s.viewOf()
				s.watched = &watchedView{n: a.Changes, v: v, text: string(js.Marshal(v))}
			}
			if s.watched.text != shown {
				write(s.watched.v)
				shown = s.watched.text
			}
		}
		send(true)
		app := isTrue(req, "app")
		if app {
			a.AppOpen++
		}
		var counted func()
		if p := c.Peer(); app && p != nil && p.Pid != 0 && p.App != nil && p.App() {
			counted = a.AppWatch(p.Pid)
		}
		stop := a.Watch(func() { send(false) })
		l := a.Loop()
		return func() {
			l.Run(func() {
				stop()
				if counted != nil {
					counted()
				}
				if app {
					a.AppOpen--
				}
			})
		}
	case "update-said":
		return done(a.SaidUpdate(req))
	case "command":
		event := s.peerByID(req["event"])
		payload := req["payload"]
		if string(payload) == "null" {
			payload = nil
		}
		token := strPtr(req, "token")
		on, why := s.onOf(req["on"])
		if why != "" {
			return done(no(why, "", ""))
		}
		if on != "" {
			return done(a.Peers.Remote(on, event, proof, payload, token))
		}
		var e engine.Event
		if json.Unmarshal(event, &e) != nil {
			return done(no(copy.Say("peer.not-command"), "bad-request", ""))
		}
		return done(a.Local(e, proof, payload, token))
	case "place":
		var w engine.Work
		json.Unmarshal(req["spec"], &w)
		id, why := engine.Place(a.Model, w, a.Now())
		o := js.Obj{{K: "ok", V: true}, {K: "id", V: id}, {K: "name", V: engine.NameOf(a.Model, id)}}
		if why != "" {
			o = append(o, js.KV{K: "why", V: why})
		}
		return done(o)
	case "read":
		// Read a paired Mac now rather than at the next turn: serve --on waits for its URL this way.
		if on, why := s.onOf(req["peer"]); why == "" && on != "" {
			a.Peers.ReadPeer(on)
		}
		return done(s.viewOf())
	case "pair":
		return done(a.Peers.Pair(js.String(req["address"])))
	case "confirm":
		return done(a.Peers.Confirm(js.String(req["peer"]), js.String(req["code"]), proof))
	case "ask-person":
		var ev engine.Event
		json.Unmarshal(req["event"], &ev)
		if wm := req.Str("wholeMac"); ev.Type == "set-offers" && isString(req["wholeMac"]) {
			pick, why := s.WholeMacAccount(wm)
			if pick == nil {
				return done(no(why, "", ""))
			}
			return done(a.AskPerson(ev, pick))
		}
		if ev.Type == "set-whole-mac" && ev.Account != nil {
			pick, why := s.WholeMacAccount(ev.Account.Name)
			if pick == nil {
				return done(no(why, "", ""))
			}
			return done(a.AskPerson(engine.Event{Type: "set-whole-mac", Account: pick}, nil))
		}
		return done(a.AskPerson(ev, nil))
	case "answer-ask":
		return done(a.AnswerAsk(js.String(req["id"]), proof, req.Str("why")))
	case "macs":
		return s.macs(req, write, c)
	case "macs-closed":
		opener := openerOf(req)
		onHost(s, func() struct{} { s.host.Undiscover(opener); return struct{}{} })
		return done(js.Obj{{K: "ok", V: true}})
	case "new-tls-key":
		said, ok := onHost2(s, func() (string, string) {
			said, ok := s.host.NewTLSKey()
			if ok {
				return said, ""
			}
			return "", said
		})
		if ok != "" {
			return done(no(ok, "", ""))
		}
		return done(js.Obj{{K: "ok", V: true}, {K: "said", V: said}})
	case "hello":
		address := js.String(req["address"])
		var got json.RawMessage
		var err error
		gone := func() bool { p := c.Peer(); return p != nil && p.Closed != nil && p.Closed() }
		if s.onLoop {
			err = s.host.DialDirect(address, func() error { var e error; got, e = a.Deps().Transport.Hello(address, 10_000, nil); return e }, gone)
		} else {
			// The dial waits off the loop for macOS's permission; the hello itself goes back on it.
			l := a.Loop()
			err = agent.Await(l, func() error {
				return s.host.DialDirect(address, func() error {
					var e error
					l.Run(func() { got, e = a.Deps().Transport.Hello(address, 10_000, nil) })
					return e
				}, gone)
			})
		}
		if err != nil {
			if codeOf(err) == "LOCAL_NETWORK" {
				return done(js.Obj{{K: "ok", V: false}, {K: "why", V: err.Error()}, {K: "code", V: "local-network"}})
			}
			return done(no(copy.Say("service.nothing-answered", "address", address, "why", err.Error()), "", ""))
		}
		return done(js.Obj{{K: "ok", V: true}, {K: "hello", V: got}})
	case "update":
		on, why := s.onOf(req["on"])
		switch {
		case why != "":
			return done(no(why, "", ""))
		case on == "":
			if a.Deps().Update == nil {
				return done(no(copy.Say("update.not-installed", "mac", a.Model.Self.Name), "", ""))
			}
			return done(a.Deps().Update())
		}
		r := a.RemoteOp(on, "update", js.Obj{}, "")
		if !r.OK {
			return done(r.Obj())
		}
		o, _ := agent.OrderedObject(r.Raw)
		return done(set(o, "ok", true))
	case "quit":
		ends := engine.QuitEnds(a.Model)
		def := len(ends) == 0 || isTrue(req, "force") || a.Model.Facts.Quitting
		if def {
			write(js.Obj{{K: "ok", V: true}, {K: "ends", V: ends}})
		} else {
			write(js.Obj{{K: "ok", V: false}, {K: "confirm", V: true}, {K: "why", V: engine.QUIT_SAYS}, {K: "ends", V: ends}})
		}
		c.End()
		if def {
			s.quit()
		}
		return nil
	case "remove-plan":
		plan, ok := a.Deps().Lifecycle.Plan()
		if !ok {
			return done(no(copy.Say("remove.data-unread"), "", ""))
		}
		o, _ := agent.OrderedObject(plan)
		return done(append(js.Obj{{K: "ok", V: true}}, o...))
	case "recheck":
		onHost(s, func() struct{} { s.host.RecheckPerson(); return struct{}{} })
		s.resumeNeedsLater(a.Now(), "github")
		return done(js.Obj{{K: "ok", V: true}})
	case "setup":
		var ans SetupAnswers
		if r := req["offers"]; len(r) > 0 && r[0] == '{' {
			var o engine.Offers
			json.Unmarshal(r, &o)
			ans.Offers = &o
		}
		ans.Account = isTrue(req, "account")
		if isString(req["wholeMac"]) {
			w := req.Str("wholeMac")
			ans.WholeMac = &w
		}
		ans.AddUser = isTrue(req, "addUser")
		if t := req.Str("tailscale"); t == "install" || t == "later" {
			ans.Tailscale = t
		}
		var p *agent.Proof
		if proof != nil {
			p = &agent.Proof{}
			json.Unmarshal(proof, p)
		}
		write(s.SetupPass(s.b, s.version, ans, p))
		// What the services need starts now, not at the next turn: Tart downloads while the person reads on.
		s.resumeNeedsLater(a.Now())
		c.End()
		return nil
	}
	return s.work(req, write, c)
}

// resumeNeedsLater starts the needs' judging without waiting for it.
func (s *Shell) resumeNeedsLater(now int64, force ...string) {
	s.a.Loop().Go(func() { s.ResumeNeeds(now, force...) })
}

func isString(r json.RawMessage) bool { return len(r) > 0 && r[0] == '"' }

func strPtr(r shell.Req, k string) *string {
	if isString(r[k]) {
		v := r.Str(k)
		return &v
	}
	return nil
}

// openerOf is who has Add a Mac open: the app, or one taskbox pair by its pid; a caller that doesn't say is one.
func openerOf(req shell.Req) string { return js.Slice(req.Str("opener"), 64) }

func codeOf(err error) string {
	if c, ok := err.(interface{ ErrorCode() string }); ok {
		return c.ErrorCode()
	}
	return ""
}

// macs is the network's Macs for Add a Mac and taskbox pair; a Mac without the read says why.
func (s *Shell) macs(req shell.Req, write func(any), c Conn) func() {
	a := s.a
	var known Known
	known.Names, known.Addresses = []string{}, []string{}
	for p := range a.Model.Machines.Values() {
		if p.State != "ready" {
			continue
		}
		known.Names = append(known.Names, p.Name)
		if ad := a.Shell.Addresses[p.ID]; ad != "" {
			known.Addresses = append(known.Addresses, ad)
		}
	}
	without := a.Model.Install.Setup.Step("tailscale").State == "skipped"
	read := func() nets.NetworkRead { return onHost(s, func() nets.NetworkRead { return s.host.Nearby(without) }) }
	// Add a Mac is open: this Mac takes direct asks for a while, and shows what to type on the other Mac.
	a.Peers.OpenToPairing()
	here, lan := "", ""
	if a.Peers.TLS != nil {
		here = onHost(s, s.host.DirectAddress)
		lan = onHost(s, s.host.Lan)
	}
	wait, stop := agent.Sleep(a.Loop(), a.Deps().Clock, macsWaitMs)
	list := ListMacs(a.Loop(), read, s.hello, known, wait)
	stop()
	o := list.obj()
	if here != "" {
		o = append(o, js.KV{K: "here", V: here})
	}
	if lan != "" {
		o = append(o, js.KV{K: "lan", V: lan})
	}
	write(o)
	// Then Bonjour looks for Macs on this network, and the next read lists them: only on the direct path's list.
	if list.OK && list.Local {
		opener := openerOf(req)
		onHost(s, func() struct{} { s.host.Discover(opener); return struct{}{} })
	}
	c.End()
	return nil
}

// work is the run loop's reads and bytes: code sent ahead of a job, an item's log and outputs, the checks and this
// Mac's log. Each acts here, or on the paired Mac named in on.
func (s *Shell) work(req shell.Req, write func(any), c Conn) func() {
	a := s.a
	done := func(v any) func() { write(v); c.End(); return nil }
	on, why := s.onOf(req["on"])
	if why != "" {
		return done(no(why, "", ""))
	}
	onName := ""
	if on != "" {
		onName = engine.NameOf(a.Model, on)
	}
	op := req.Str("op")
	switch op {
	case "upload":
		size := num(req, "size", 0)
		sha := js.String(req["sha256"])
		sizeRaw, _ := json.Marshal(size)
		in, why := a.Incoming(a.Model.Self.ID, sizeRaw, json.RawMessage(js.Marshal(sha)))
		if in == nil {
			return done(no(why, "", ""))
		}
		// The bytes come off the loop, as the socket gives them; each piece is written holding it.
		r := c.Take()
		l := a.Loop()
		finished := agent.NewFuture[string](l)
		go func() {
			b := make([]byte, 64*1024)
			for {
				n, err := r.Read(b)
				over := false
				if n > 0 {
					chunk := b[:n]
					l.Run(func() {
						in.Write(chunk)
						if in.Done() {
							finished.Resolve(in.Finish())
							over = true
						}
					})
				}
				if over {
					return
				}
				if err != nil {
					// The caller went before every byte came: nothing is kept, and there is no one to answer.
					l.Run(func() { in.Abort() })
					return
				}
			}
		}()
		if why := finished.Wait(); why != "" {
			return done(no(why, "", ""))
		}
		if on == "" {
			return done(js.Obj{{K: "ok", V: true}})
		}
		r2 := a.Forward(on, sha, int64(size))
		if r2.OK {
			return done(js.Obj{{K: "ok", V: true}})
		}
		return done(r2.Obj())
	case "logs":
		id := js.String(req["id"])
		offset := num(req, "offset", 0)
		streams := isTrue(req, "streams")
		wait := num(req, "wait", 0)
		if on != "" {
			return done(a.RemoteLog(on, id, offset, streams, wait))
		}
		return done(a.LogWhen(id, offset, a.Model.Self.ID, streams, wait))
	case "outputs":
		id := js.String(req["id"])
		if on != "" {
			return done(a.FetchOutputs(on, id))
		}
		return done(a.OutputsOf(id, ""))
	case "outputs-got":
		id := js.String(req["id"])
		if on != "" {
			r := a.RemoteOp(on, "outputs-got", js.Obj{{K: "id", V: id}}, "")
			if r.OK {
				return done(js.Obj{{K: "ok", V: true}})
			}
			return done(r.Obj())
		}
		r := a.OutputsGot(id, "")
		if r.OK {
			return done(js.Obj{{K: "ok", V: true}})
		}
		return done(r)
	case "checks":
		r := s.checks(on)
		if !r.ok {
			return done(no(r.why, r.code, ""))
		}
		return done(r.obj(cli.CheckLines(r.name, r.failing, r.offered, r.fileVault, r.stuck)))
	case "log":
		var want agent.LogWant
		if n, ok := agent.Body(req).Num("sinceMs"); ok {
			t := a.Now() - int64(n)
			want.Since = &t
		} else if n, ok := agent.Body(req).Num("offset"); ok {
			o := int64(n)
			want.Offset = &o
		} else {
			n := 100
			want.Lines = &n
		}
		asJSON := isTrue(req, "json")
		var r agent.LogRead
		if on == "" {
			r = a.OwnLog(want, asJSON)
		} else {
			p := a.PeerLog(on, want, asJSON)
			if !p.OK {
				return done(no(p.Why, p.Code, ""))
			}
			r = p.LogRead
		}
		o := js.Obj{{K: "ok", V: true}, {K: "tail", V: r.Text}, {K: "end", V: r.End}}
		if r.Cut {
			o = append(o, js.KV{K: "cut", V: true})
		}
		return done(o)
	case "restart":
		now := isTrue(req, "now")
		if on != "" {
			r := a.RemoteOp(on, "restart", js.Obj{{K: "now", V: now}}, "")
			if !r.OK {
				return done(r.Obj())
			}
			said := ""
			if v, ok := r.Body["said"]; ok && string(v) != "null" {
				said = js.String(v)
			}
			return done(js.Obj{{K: "ok", V: true}, {K: "said", V: said}})
		}
		return done(a.Restart(a.Model.Self.ID, now))
	case "report":
		by := ""
		if isString(req["by"]) {
			by = js.Slice(req.Str("by"), 80)
		}
		return done(s.report(on, by))
	case "about":
		var r agent.OpResult
		if on != "" {
			r = a.RemoteOp(on, "about", js.Obj{}, "")
		} else {
			_, raw := a.About()
			r = agent.OpResult{OK: true, Body: agent.Body{"about": raw}}
		}
		if !r.OK {
			return done(r.Obj())
		}
		about, ok := aboutOf(r.Body["about"])
		if !ok {
			return done(no(copy.Say("service.about-unread", "mac", onName), "", ""))
		}
		lines := append(agent.AboutLines(about), notShared(onName, r.Body)...)
		return done(js.Obj{{K: "ok", V: true}, {K: "about", V: r.Body["about"]}, {K: "lines", V: lines}})
	case "items":
		q := engine.HistoryQueryOf(anyOf(req))
		name := onName
		if on == "" {
			name = a.Model.Self.Name
			items, next := engine.History(a.Model, a.Now(), q)
			o := js.Obj{{K: "ok", V: true}, {K: "name", V: name}, {K: "items", V: items}}
			if next != nil {
				o = append(o, js.KV{K: "next", V: js.Obj{{K: "since", V: next.Since}, {K: "id", V: next.ID}}})
			}
			return done(o)
		}
		r := a.RemoteOp(on, "items", queryObj(q), "")
		if !r.OK {
			return done(r.Obj())
		}
		items := json.RawMessage("[]")
		if v := r.Body["items"]; len(v) > 0 && v[0] == '[' {
			items = v
		}
		o := js.Obj{{K: "ok", V: true}, {K: "name", V: name}, {K: "items", V: items}}
		nb := agent.BodyOf(r.Body["next"])
		if since, ok := nb.Num("since"); ok {
			if id, ok := nb.Str("id"); ok {
				o = append(o, js.KV{K: "next", V: js.Obj{{K: "since", V: since}, {K: "id", V: id}}})
			}
		}
		return done(o)
	case "vms":
		if on == "" {
			return done(js.Obj{{K: "ok", V: true}, {K: "name", V: a.Model.Self.Name}, {K: "vms", V: a.VMs()}})
		}
		r := a.RemoteOp(on, "vm-list", js.Obj{}, "")
		if !r.OK {
			return done(r.Obj())
		}
		vms := json.RawMessage("[]")
		if v := r.Body["vms"]; len(v) > 0 && v[0] == '[' {
			vms = v
		}
		return done(js.Obj{{K: "ok", V: true}, {K: "name", V: onName}, {K: "vms", V: vms}})
	case "vm-stop":
		vm := ""
		if v, ok := req["vm"]; ok && string(v) != "null" {
			vm = js.String(v)
		}
		if on == "" {
			return done(a.StopVM(vm, nil))
		}
		r := a.RemoteOp(on, "vm-stop", js.Obj{{K: "vm", V: vm}}, "")
		if !r.OK {
			return done(r.Obj())
		}
		said := ""
		if v, ok := r.Body["said"]; ok && string(v) != "null" {
			said = js.String(v)
		}
		return done(js.Obj{{K: "ok", V: true}, {K: "said", V: said}})
	}
	return done(no(copy.Say("service.unknown-op", "op", js.String(req["op"])), "", ""))
}

// anyOf is a request's fields as plain values, for the engine's readers.
func anyOf(req shell.Req) map[string]any {
	out := map[string]any{}
	for k, v := range req {
		var x any
		json.Unmarshal(v, &x)
		out[k] = x
	}
	return out
}

func queryObj(q engine.HistoryQuery) js.Obj {
	raw := js.Marshal(q)
	o, _ := agent.OrderedObject(raw)
	if o == nil {
		o = js.Obj{}
	}
	return o
}

// aboutOf reads an about answer, as service.ts checks one: a name, an install and launchd.
func aboutOf(raw json.RawMessage) (*agent.About, bool) {
	b := agent.BodyOf(raw)
	if _, ok := b.Str("name"); !ok || !js.Truthy(b["install"]) || !js.Truthy(b["launchd"]) {
		return nil, false
	}
	var ab agent.About
	if json.Unmarshal(raw, &ab) != nil {
		return nil, false
	}
	return &ab, true
}

// notShared: a paired Mac's about without its health says so, and where to turn it on.
func notShared(on string, body agent.Body) []string {
	if c, _ := body.Str("code"); on != "" && c == "not-shared" {
		return []string{copy.Say("peer.not-shared", "mac", on)}
	}
	return nil
}

type checked struct {
	ok        bool
	name      string
	failing   []string
	offered   []engine.OfferRow
	fileVault bool
	stuck     []string
	why, code string
}

func (r checked) obj(lines []string) js.Obj {
	o := js.Obj{{K: "ok", V: true}, {K: "name", V: r.name}, {K: "failing", V: orEmpty(r.failing)}, {K: "offered", V: r.offered}}
	if r.fileVault {
		o = append(o, js.KV{K: "fileVault", V: true})
	}
	if len(r.stuck) > 0 {
		o = append(o, js.KV{K: "stuck", V: r.stuck})
	}
	return append(o, js.KV{K: "lines", V: lines})
}

func orEmpty(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// checks is taskbox check: this Mac's checks, or a paired Mac's read now (not the last turn's read).
func (s *Shell) checks(on string) checked {
	a := s.a
	m := a.Model
	if on == "" {
		r := checked{ok: true, name: m.Self.Name, failing: m.Facts.Failing, offered: engine.OfferRows(m), fileVault: m.Facts.FileVault != nil && *m.Facts.FileVault}
		for _, f := range m.Facts.Failing {
			if f == "job-stuck" {
				r.stuck = m.Facts.Stuck
			}
		}
		return r
	}
	mac := engine.NameOf(m, on)
	if p := m.Machines.At(on); p == nil || p.State != "ready" {
		return checked{why: copy.Say("peer.not-paired-here", "me", m.Self.Name, "peer", mac), code: "not-paired"}
	}
	why := a.Peers.ReadPeer(on)
	p := a.Model.Machines.At(on)
	if why != "" || p == nil || p.Read == nil {
		if why == "" {
			why = copy.Say("service.no-reply")
		}
		return checked{why: copy.Say("service.didnt-answer", "mac", mac, "why", why)}
	}
	st := p.Read.Status
	return checked{ok: true, name: mac, failing: st.Failing, offered: []engine.OfferRow{}, fileVault: st.FileVault, stuck: st.Stuck}
}

// report is taskbox report: about, check, vm list, the log's last lines and the versions, for this Mac or a
// paired one, in one file here. A part that can't be read says why; the rest is still there. Nothing is sent.
func (s *Shell) report(on, by string) js.Obj {
	a := s.a
	l := a.Loop()
	me := a.Model.Self.Name
	mac := me
	if on != "" {
		mac = engine.NameOf(a.Model, on)
	}
	type part struct {
		lines []string
		why   string
	}
	of := func(r agent.OpResult, lines func(agent.Body) part) part {
		if !r.OK {
			return part{why: r.Why}
		}
		return lines(r.Body)
	}
	onName := ""
	if on != "" {
		onName = mac
	}
	parts := []*agent.Future[part]{
		agent.Spawn(l, func() part {
			var r agent.OpResult
			if on != "" {
				r = a.RemoteOp(on, "about", js.Obj{}, "")
			} else {
				_, raw := a.About()
				r = agent.OpResult{OK: true, Body: agent.Body{"about": raw}}
			}
			return of(r, func(b agent.Body) part {
				x, ok := aboutOf(b["about"])
				if !ok {
					return part{why: copy.Say("service.about-unread", "mac", mac)}
				}
				lines := agent.AboutLines(x)
				if x.Telemetry != nil {
					lines = append(lines, string(js.Marshal(js.Obj{{K: "telemetry", V: x.Telemetry}})))
				}
				return part{lines: append(lines, notShared(onName, b)...)}
			})
		}),
		agent.Spawn(l, func() part {
			r := s.checks(on)
			if !r.ok {
				return part{why: r.why}
			}
			return part{lines: cli.CheckLines(r.name, r.failing, r.offered, r.fileVault, r.stuck)}
		}),
		agent.Spawn(l, func() part {
			if on == "" {
				return part{lines: cli.VMLines(mac, js.Marshal(a.VMs()))}
			}
			return of(a.RemoteOp(on, "vm-list", js.Obj{}, ""), func(b agent.Body) part {
				vms := json.RawMessage("[]")
				if v := b["vms"]; len(v) > 0 && v[0] == '[' {
					vms = v
				}
				return part{lines: cli.VMLines(mac, vms)}
			})
		}),
		agent.Spawn(l, func() part {
			n := 300
			var text string
			if on == "" {
				text = a.OwnLog(agent.LogWant{Lines: &n}, false).Text
			} else {
				p := a.PeerLog(on, agent.LogWant{Lines: &n}, false)
				if !p.OK {
					return part{why: p.Why}
				}
				text = p.Text
			}
			if text == "" {
				return part{lines: []string{copy.Say("report.empty")}}
			}
			return part{lines: strings.Split(text, "\n")}
		}),
	}
	got := agent.All(parts)
	var versions []string
	if by != "" {
		versions = append(versions, copy.Say("report.made-here-by", "mac", me, "version", a.Deps().Version, "by", by))
	} else {
		versions = append(versions, copy.Say("report.made-here", "mac", me, "version", a.Deps().Version))
	}
	for p := range a.Model.Machines.Values() {
		if p.State != "ready" {
			continue
		}
		if p.Read != nil {
			versions = append(versions, copy.Say("report.peer-read", "mac", p.Name, "version", p.Read.Status.Version, "time", time.UnixMilli(p.Read.At).UTC().Format("15:04")))
		} else {
			versions = append(versions, copy.Say("report.peer-unread", "mac", p.Name))
		}
	}
	section := func(title string, p part) []string {
		out := []string{"== " + title}
		if p.why != "" {
			out = append(out, copy.Say("report.unread", "why", p.why))
		} else {
			out = append(out, p.lines...)
		}
		return append(out, "")
	}
	now := a.Now()
	lines := []string{copy.Say("report.title", "mac", mac, "madeOn", me, "at", isoTime(now)), copy.Say("report.holds"), ""}
	lines = append(lines, section(copy.Say("report.versions"), part{lines: versions})...)
	lines = append(lines, section(copy.Say("report.about", "mac", mac), got[0])...)
	lines = append(lines, section(copy.Say("report.check", "mac", mac), got[1])...)
	lines = append(lines, section(copy.Say("report.vms", "mac", mac), got[2])...)
	lines = append(lines, section(copy.Say("report.log", "mac", mac), got[3])...)
	text := a.Secretless(strings.Join(lines, "\n"))
	path, err := saveReport(filepath.Join(filepath.Dir(a.Deps().Paths.Log), "reports"), mac, now, text)
	if err != nil {
		return no(copy.Say("report.cant-save", "why", err.Error()), "", "")
	}
	return js.Obj{{K: "ok", V: true}, {K: "path", V: path}, {K: "text", V: text}}
}

// isoTime is Date.toISOString.
func isoTime(ms int64) string { return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z") }

// ReportsKept is how many reports are kept in the folder: the newest.
const ReportsKept = 10

var reportFile = regexp.MustCompile(`^taskbox-report-.*\.txt$`)

func saveReport(dir, mac string, at int64, text string) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	stamp := strings.NewReplacer("-", "", ":", "").Replace(isoTime(at))
	stamp = strings.Replace(stamp, "T", "-", 1)[:15]
	file := filepath.Join(dir, "taskbox-report-"+mac+"-"+stamp+".txt")
	if err := os.WriteFile(file, []byte(text+"\n"), 0o600); err != nil {
		return "", err
	}
	es, _ := os.ReadDir(dir)
	type f struct {
		name string
		t    time.Time
	}
	var old []f
	for _, e := range es {
		if reportFile.MatchString(e.Name()) {
			if st, err := os.Stat(filepath.Join(dir, e.Name())); err == nil {
				old = append(old, f{e.Name(), st.ModTime()})
			}
		}
	}
	sort.SliceStable(old, func(i, j int) bool { return old[i].t.After(old[j].t) })
	for i := ReportsKept; i < len(old); i++ {
		os.Remove(filepath.Join(dir, old[i].name))
	}
	return file, nil
}

func ownerOf(st os.FileInfo) int {
	if s, ok := st.Sys().(*syscall.Stat_t); ok {
		return int(s.Uid)
	}
	return -1
}
