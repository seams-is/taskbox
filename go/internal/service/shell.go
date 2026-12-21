package service

import (
	"encoding/json"
	"io"
	"time"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/host"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/life"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/shell"
)

// Net is one network as the shell listens on it: where, whom it answers, and whether its wire is TLS. Reads is
// how many times the network has been read, so the listener follows each new read; below 0: it doesn't count them,
// and is followed every turn.
type Net interface {
	Allows(ip string) bool
	Listen() []string
	TLS() bool
	Reads() int
}

// Parts is everything the background process is made of (service.ts ShellParts). RunAgent passes the real ones;
// tests pass temp folders, a test key, a fake Mac and loopback. Every part is called holding the loop, as the agent
// calls its deps: one that blocks goes off it itself (RunAgent's do, through Await), except Setup, whose calls go
// off the loop here unless it is an OnLoop.
type Parts struct {
	Paths      agent.Paths
	Clock      agent.Clock
	Loop       *agent.Loop
	Ticker     *agent.Ticker
	UID        int
	Caller     func(token []byte) error // who may send what only Taskbox.app sends (FromAppOnly): the app this runs inside
	Key        agent.DeviceKey
	Person     func() string
	Handover   func() *agent.Handover
	Host       agent.Host
	Setup      host.Setup
	Name       string // this Mac's name, as the host reads it
	Networks   []Net
	TLS        *peer.Identity // nil: the direct path is off
	Executors  []agent.Executor
	Transport  agent.Transport
	Binding    Binding
	Unregister func() error
	Log        agent.Log
	PeerPort   int
	Version    string
	Restarter  interface {
		Restarter
		Init()
	}
	Update    func() js.Obj
	About     func() (agent.MacPart, error)
	Restart   func()
	Connect   func(e engine.Effect, report func(engine.Event)) error
	Data      *life.DataDeps
	GithubKey interface{ Forget() error }
	Made      func(a *agent.Agent)
	Exit      func()
	Pid       int
	Hostname  string
}

// Running is a started shell: its agent, the port other Macs reach it on, and how to stop it.
type Running struct {
	Agent     *agent.Agent
	Shell     *Shell
	listeners []*peer.Listener
	halt      func() // holding the loop
	close     func()
	stopped   bool
}

// PeerPort is the first listener's port, 0 with none.
func (r *Running) PeerPort() int {
	for _, l := range r.listeners {
		if p := l.Port(); p != 0 {
			return p
		}
	}
	return 0
}

// Stop stops it: the agent's loops, then the socket and the listeners. Called off the loop.
func (r *Running) Stop() {
	r.Agent.Loop().Run(func() { r.StopHolding() })
}

// StopHolding is Stop, holding the loop.
func (r *Running) StopHolding() {
	if r.stopped {
		return
	}
	r.stopped = true
	r.halt()
	r.close()
}

// receiver answers other Macs on the agent's loop.
type receiver struct{ a *agent.Agent }

func (r receiver) Hello(direct bool) any {
	var v any
	r.a.Loop().Run(func() { v = r.a.Peers.Hello(direct) })
	return v
}
func (r receiver) Receive(body json.RawMessage, from string) any {
	var v any
	r.a.Loop().Run(func() { v = r.a.Peers.Receive(body, from) })
	return v
}
func (r receiver) ReceiveUpload(e json.RawMessage, body io.Reader) any {
	var v any
	r.a.Loop().Run(func() { v = r.a.Peers.ReceiveUpload(e, body) })
	return v
}
func (r receiver) ReceiveDownload(body json.RawMessage) (reply any, file string) {
	r.a.Loop().Run(func() { reply, file = r.a.Peers.ReceiveDownload(body) })
	return
}

// Transport is peer.Transport as the agent calls it, holding the loop: each request goes off it.
type Transport struct {
	L *agent.Loop
	T *peer.Transport
}

func ms(n int64) time.Duration { return time.Duration(n) * time.Millisecond }

func (t Transport) Post(address string, e agent.Envelope, timeoutMs int64, cert string) (json.RawMessage, error) {
	type r struct {
		v   json.RawMessage
		err error
	}
	x := agent.Outside(t.L, func() r { v, err := t.T.Post(address, e, ms(timeoutMs), cert); return r{v, err} })
	return x.v, x.err
}
func (t Transport) Hello(address string, timeoutMs int64, saw agent.Saw) (json.RawMessage, error) {
	type r struct {
		v   json.RawMessage
		err error
	}
	var s peer.Saw
	if saw != nil {
		// What the address presented is told on the loop, as everything the agent owns is touched.
		s = func(cert, at string) { t.L.Run(func() { saw(cert, at) }) }
	}
	x := agent.Outside(t.L, func() r { v, err := t.T.Hello(address, ms(timeoutMs), s); return r{v, err} })
	return x.v, x.err
}
func (t Transport) Upload(address string, e agent.Envelope, file string, timeoutMs int64, cert string) (json.RawMessage, error) {
	type r struct {
		v   json.RawMessage
		err error
	}
	x := agent.Outside(t.L, func() r { v, err := t.T.Upload(address, e, file, ms(timeoutMs), cert); return r{v, err} })
	return x.v, x.err
}
func (t Transport) Download(address string, e agent.Envelope, file string, timeoutMs int64, cert string) (json.RawMessage, error) {
	type r struct {
		v   json.RawMessage
		err error
	}
	x := agent.Outside(t.L, func() r { v, err := t.T.Download(address, e, file, ms(timeoutMs), cert); return r{v, err} })
	return x.v, x.err
}
func (t Transport) TLS(address string) bool { return t.T.TLS(address) }
func (t Transport) Probe(address string, timeoutMs int64) string {
	s := agent.Outside(t.L, func() string {
		s, err := t.T.Probe(address, ms(timeoutMs))
		if err != nil {
			return "refused"
		}
		return s
	})
	return s
}

// UpdateWhenOpen is taskbox update here: Taskbox checks for updates, so with it closed nothing would, and it says so
// rather than "checking". update nil: not the installed app.
func UpdateWhenOpen(a func() *agent.Agent, update func() js.Obj, name string) func() js.Obj {
	return func() js.Obj {
		if update != nil && a() != nil && a().AppOpen > 0 {
			return update()
		}
		id := "update.not-installed"
		if update != nil {
			id = "update.app-closed"
		}
		return no(copy.Say(id, "mac", name), "", "")
	}
}

// StartShell starts the agent, the CLI's socket and the listener for other Macs, which follows this Mac's address
// on the network. Called off the loop.
func StartShell(p Parts) (*Running, error) {
	l := p.Loop
	notify := func(t string) { p.Log("notice: "+t, "info", nil) }
	version := p.Version
	var made *agent.Agent
	notice := func(t string) {
		if made != nil {
			made.Notice(t)
		} else {
			notify(t)
		}
	}
	wait := func(n int64) {
		f, _ := agent.Sleep(l, p.Clock, n)
		f.Wait()
	}
	lc := life.New(life.Deps{Paths: p.Paths, Unregister: p.Unregister, Log: p.Log, Notify: notice, Data: p.Data, Wait: wait, GithubKey: p.GithubKey,
		Ending: func() int {
			if made == nil {
				return 0
			}
			return engine.BusyWith(made.Model)
		}})
	d := agent.Deps{
		Paths: p.Paths, Clock: p.Clock, Loop: l, Ticker: p.Ticker, Self: engine.Self{ID: engine.MachineID(p.Key.Key()), Name: p.Name, UID: int64(p.UID)}, Version: version, Key: p.Key,
		Person: p.Person, Handover: p.Handover, Host: p.Host, Transport: p.Transport, Executors: p.Executors, Lifecycle: lc, Notify: notify, Log: p.Log,
		About: p.About, Restart: p.Restart, Connect: p.Connect, Pid: p.Pid, Hostname: p.Hostname,
	}
	if p.Restarter != nil {
		d.RestartDue = p.Restarter.RestartDue
	}
	d.Update = UpdateWhenOpen(func() *agent.Agent { return made }, p.Update, p.Name)
	a := agent.New(d)
	made = a
	if p.Made != nil {
		p.Made(a)
	}
	var err error
	l.Run(func() {
		if p.Restarter != nil {
			p.Restarter.Init()
		}
		err = a.Start(true)
	})
	if err != nil {
		return nil, err
	}
	var restarter Restarter
	if p.Restarter != nil {
		restarter = p.Restarter
	}
	r := &Running{Agent: a}
	quitting := false
	quit := func() {
		if quitting {
			return
		}
		quitting = true
		l.Go(func() {
			a.Quit()
			p.Log(copy.Say("service.quit", "version", version), "info", nil)
			go func() {
				r.Stop()
				if p.Exit != nil {
					p.Exit()
				}
			}()
		})
	}
	s := NewShell(a, p.Setup, p.Binding, version, restarter, quit)
	r.Shell = s
	h := s.Handler()
	local, err := shell.Listen(p.Paths.Socket, p.UID, func(req shell.Req, c *shell.Conn) func() { return h(req, c) }, func(line, level string) { p.Log(line, level, nil) }, &shell.Gate{Needs: FromAppOnly, Check: p.Caller})
	if err != nil {
		l.Run(a.Stop)
		return nil, err
	}
	// The direct path's certificate, bound to the device key by a signed statement: signed once, and while it
	// couldn't be (the device key didn't answer), tried again at most once a minute, one at a time.
	id := p.TLS
	tried := int64(0)
	trying, ever := false, false
	bind := func() {
		if id == nil || a.Peers.TLS != nil || trying || (ever && p.Clock.Now()-tried < 60_000) {
			return
		}
		trying = true
		st, err := peer.StatementOf(p.Key, a.Model.Self.Name, id.DER, p.Clock.Now())
		if err != nil {
			p.Log(copy.Say("tls.unsigned", "why", err.Error()), "warn", nil)
		} else {
			a.Peers.TLS = &st
		}
		trying, ever, tried = false, true, p.Clock.Now()
	}
	l.Run(bind)
	// One listener per network: a network whose wire is TLS answers only once this machine can say its
	// certificate is its own. The direct path's listens only while it is in use, and answers only machines on a
	// network this one is directly on.
	inUse := func(n Net) bool { return !n.TLS() || (id != nil && a.Peers.TLS != nil && a.Peers.DirectInUse()) }
	type held struct {
		n      Net
		synced int
		off    bool
		l      *peer.Listener
	}
	recv := receiver{a}
	var held_ []*held
	for _, n := range p.Networks {
		allow := n.Allows
		if an, ok := n.(interface{ Answers(string) bool }); ok {
			allow = an.Answers
		}
		var tid *peer.Identity
		if n.TLS() {
			tid = id
		}
		ln := peer.NewListener(recv, n.Listen, p.PeerPort, allow, func(line string) { p.Log(line, "info", nil) }, tid)
		held_ = append(held_, &held{n: n, synced: -2, l: ln})
		r.listeners = append(r.listeners, ln)
	}
	// Holding the loop; each listener's sync goes off it, as it opens and closes sockets.
	syncAll := func() {
		for _, x := range held_ {
			if !inUse(x.n) {
				if !x.off && x.l.Port() != 0 {
					x.l.Stop()
					p.Log(copy.Say("net.direct-off"), "info", nil)
				}
				x.off = true
				continue
			}
			x.off = false
			now := x.n.Reads()
			if now != x.synced || now < 0 {
				x.synced = now
				x.l.Sync()
			}
		}
	}
	l.Run(syncAll)
	var unsync func()
	l.Run(func() {
		a.Peers.OnWindow = syncAll
		unsync = a.Ticker.Every(agent.TurnMs, func() {
			if id != nil && a.Peers.TLS == nil {
				l.Go(bind)
			}
			syncAll()
			l.Go(func() { s.ResumeSetup(p.Binding, version) })
			l.Go(func() { s.ResumeNeeds(p.Clock.Now()) })
		})
	})
	p.Log(copy.Say("service.started", "version", version, "mac", p.Name), "info", nil)
	r.halt = func() { unsync(); a.Stop() }
	r.close = func() {
		local.Stop()
		for _, x := range r.listeners {
			x.Stop()
		}
	}
	return r, nil
}
