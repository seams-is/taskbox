//go:build testhooks

package service

// The background process put together, for the tests (test/go-agent.ts puts this in startShell's place): the
// agent's deps are the test's own over the bridge, as an agent's are, and the socket and the listeners for other
// Macs are real, on the test's folder and loopback.

import (
	"encoding/json"
	"errors"
	"slices"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/host"
	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/peer"
)

func init() { agent.BridgeExt = serveShell }

// shellSpec is what the test's ShellParts hold beyond an agent's deps.
type shellSpec struct {
	Networks []struct {
		Allowed  []string `json:"allowed"`
		Answered []string `json:"answered"`
		TLS      bool     `json:"tls"`
	} `json:"networks"`
	TLS *struct {
		Key  string `json:"key"`
		Cert string `json:"cert"`
	} `json:"tls"`
	PeerPort  int      `json:"peerPort"`
	UID       int      `json:"uid"`
	Name      string   `json:"name"`
	CallerWhy *string  `json:"callerWhy"`
	HostHas   []string `json:"hostHas"`
	Restarter bool     `json:"restarter"`
}

var (
	running  *Running
	progress = map[int64]func(string){}
	nextProg int64
)

func serveShell(b *agent.Bridge, fn string, args []json.RawMessage) (any, bool, error) {
	switch fn {
	case "new-shell":
		d, err := b.DepsOf(args[0])
		if err != nil {
			return nil, true, err
		}
		var s shellSpec
		if err := json.Unmarshal(args[1], &s); err != nil {
			return nil, true, err
		}
		p := Parts{
			Paths: d.Paths, Clock: d.Clock, Loop: d.Loop, UID: s.UID, Key: d.Key, Person: d.Person, Handover: d.Handover, Host: d.Host,
			Setup: bSetup{b, s.HostHas}, Name: s.Name, Executors: d.Executors, Transport: d.Transport, Binding: bBinding{b}, Log: d.Log,
			PeerPort: s.PeerPort, Version: d.Version, Update: d.Update, About: d.About, Restart: d.Restart, Connect: d.Connect, Pid: d.Pid, Hostname: d.Hostname,
			Unregister: func() error { _, err := b.Call("shell.unregister", false); return err },
			Made:       b.SetAgent,
		}
		p.Caller = func([]byte) error {
			if s.CallerWhy != nil {
				return errors.New(*s.CallerWhy)
			}
			return nil
		}
		if s.Restarter {
			p.Restarter = bRestarter{b, d.RestartDue}
		}
		for i, n := range s.Networks {
			p.Networks = append(p.Networks, bNet{b, i, n.Allowed, n.Answered, n.TLS})
		}
		if s.TLS != nil {
			id, err := peer.IdentityOf(s.TLS.Key, s.TLS.Cert)
			if err != nil {
				return nil, true, err
			}
			p.TLS = id
		}
		// Off the loop: it takes the loop for each step, as runAgent's start does.
		r := agent.Outside(b.Loop(), func() struct {
			r   *Running
			err error
		} {
			r, err := StartShell(p)
			return struct {
				r   *Running
				err error
			}{r, err}
		})
		if r.err != nil {
			return nil, true, r.err
		}
		running = r.r
		return true, true, nil
	case "shell.port":
		return running.PeerPort(), true, nil
	case "shell.stop":
		running.StopHolding()
		return nil, true, nil
	case "h.progress":
		var id int64
		var detail string
		json.Unmarshal(args[0], &id)
		json.Unmarshal(args[1], &detail)
		if f := progress[id]; f != nil {
			f(detail)
		}
		return nil, true, nil
	}
	return nil, false, nil
}

// bNet is one of the test's networks: where it listens, read from the test each time; whom it allows and answers,
// read once (the test's are loopback).
type bNet struct {
	b                 *agent.Bridge
	i                 int
	allowed, answered []string
	tls               bool
}

func (n bNet) Allows(ip string) bool  { return slices.Contains(n.allowed, ip) }
func (n bNet) Answers(ip string) bool { return slices.Contains(n.answered, ip) }
func (n bNet) TLS() bool              { return n.tls }
func (n bNet) Listen() []string {
	v, _ := n.b.Call("net.listen", true, n.i)
	var out []string
	json.Unmarshal(v, &out)
	return out
}
func (n bNet) Reads() int {
	v, _ := n.b.Call("net.reads", true, n.i)
	r := -1
	json.Unmarshal(v, &r)
	return r
}

type bRestarter struct {
	b   *agent.Bridge
	due func() string
}

func (r bRestarter) RestartDue() string {
	if r.due == nil {
		return ""
	}
	return r.due()
}
func (r bRestarter) Init() { r.b.Call("restarter.init", false) }

type bBinding struct{ b *agent.Bridge }

func (x bBinding) Read() *engine.Account {
	v, _ := x.b.Call("b.read", true)
	if len(v) == 0 || string(v) == "null" {
		return nil
	}
	var a engine.Account
	json.Unmarshal(v, &a)
	return &a
}
func (x bBinding) Write(a engine.Account) { x.b.Call("b.write", true, a) }
func (x bBinding) Machine() bool {
	v, _ := x.b.Call("b.machine", true)
	return string(v) == "true"
}

// bSetup is the test's setup host, answered holding the loop.
type bSetup struct {
	b   *agent.Bridge
	has []string
}

func (bSetup) OnLoop() {}

func (s bSetup) call(fn string, out any, args ...any) error {
	v, err := s.b.Call("h."+fn, false, args...)
	if err != nil {
		return err
	}
	if out != nil {
		return json.Unmarshal(v, out)
	}
	return nil
}

func (s bSetup) MacOS() int {
	var n int
	s.call("macos", &n)
	return n
}

// whyOf is a host's answer that is { why } instead of what was asked.
func whyOf(raw json.RawMessage) string {
	var w struct {
		Why *string `json:"why"`
	}
	if json.Unmarshal(raw, &w) == nil && w.Why != nil {
		return *w.Why
	}
	return ""
}

func (s bSetup) Account() (engine.Account, string) {
	var raw json.RawMessage
	if err := s.call("account", &raw); err != nil {
		return engine.Account{}, err.Error()
	}
	if why := whyOf(raw); why != "" {
		return engine.Account{}, why
	}
	var a engine.Account
	json.Unmarshal(raw, &a)
	return a, ""
}
func (s bSetup) Accounts() ([]engine.Account, string) {
	var raw json.RawMessage
	if err := s.call("accounts", &raw); err != nil {
		return nil, err.Error()
	}
	if len(raw) > 0 && raw[0] == '{' {
		return nil, whyOf(raw)
	}
	var a []engine.Account
	json.Unmarshal(raw, &a)
	return a, ""
}
func (s bSetup) OpenUsers() { s.call("openUsers", nil) }
func (s bSetup) AccountGone(a engine.Account) bool {
	var gone bool
	s.call("accountGone", &gone, a)
	return gone
}
func (s bSetup) Checks(o engine.Offers) (failed, shown []string) {
	var r struct{ Failed, Shown []string }
	s.call("checks", &r, o)
	return r.Failed, r.Shown
}
func (s bSetup) Tailscale() string {
	var t string
	s.call("tailscale", &t)
	return t
}

// Nearby is the test's read: { ok, state } or { ok, why, detail }; with no nearby, unreadable as service.ts has it.
func (s bSetup) Nearby(without bool) nets.NetworkRead {
	if !slices.Contains(s.has, "nearby") {
		return nets.NetworkRead{Why: nets.WhyUnreadable}
	}
	var r struct {
		OK     bool   `json:"ok"`
		Why    string `json:"why"`
		Detail string `json:"detail"`
		State  struct {
			Running  bool   `json:"running"`
			Linked   *bool  `json:"linked"`
			State    string `json:"state"`
			Local    bool   `json:"local"`
			Self     string `json:"self"`
			SelfID   string `json:"selfId"`
			Machines []struct {
				ID       string  `json:"id"`
				Online   bool    `json:"online"`
				Address  *string `json:"address"`
				Name     string  `json:"name"`
				OS       string  `json:"os"`
				LastSeen int64   `json:"lastSeen"`
				Owner    string  `json:"owner"`
			} `json:"machines"`
		} `json:"state"`
	}
	if err := s.call("nearby", &r, without); err != nil {
		return nets.NetworkRead{Why: nets.WhyUnreadable, Detail: err.Error()}
	}
	if !r.OK {
		return nets.NetworkRead{Why: r.Why, Detail: r.Detail}
	}
	st := nets.NetworkState{Running: r.State.Running, NotLinked: r.State.Linked != nil && !*r.State.Linked, State: r.State.State, Local: r.State.Local, Self: r.State.Self, SelfID: r.State.SelfID}
	for _, m := range r.State.Machines {
		n := nets.Node{ID: m.ID, Online: m.Online, Name: m.Name, OS: m.OS, LastSeen: m.LastSeen, Owner: m.Owner}
		if m.Address != nil {
			n.Address = *m.Address
		}
		st.Machines = append(st.Machines, n)
	}
	return nets.NetworkRead{OK: true, State: st}
}
func (s bSetup) DirectAddress() string {
	var a string
	s.call("directAddress", &a)
	return a
}
func (s bSetup) Lan() string {
	var a string
	s.call("lan", &a)
	return a
}

// DialDirect: a test's host with no dialDirect dials at once, as service.ts does; one with it isn't served here.
func (s bSetup) DialDirect(address string, do func() error, cancelled func() bool) error {
	if slices.Contains(s.has, "dialDirect") {
		return errors.New("go-agent: this harness doesn't serve a test host's dialDirect")
	}
	return do()
}
func (s bSetup) Discover(opener string)   { s.call("discover", nil, opener) }
func (s bSetup) Undiscover(opener string) { s.call("undiscover", nil, opener) }
func (s bSetup) NewTLSKey() (string, bool) {
	if !slices.Contains(s.has, "newTlsKey") {
		return copy.Say("tls.key-fine"), false
	}
	var r struct {
		OK   bool   `json:"ok"`
		Said string `json:"said"`
		Why  string `json:"why"`
	}
	if err := s.call("newTlsKey", &r); err != nil {
		return err.Error(), false
	}
	if r.OK {
		return r.Said, true
	}
	return r.Why, false
}
func (s bSetup) InstallTailscale() string {
	if !slices.Contains(s.has, "installTailscale") {
		return copy.Say("tailscale.install")
	}
	var t string
	s.call("installTailscale", &t)
	return t
}
func (s bSetup) Tools(o engine.Offers) host.Need {
	var n host.Need
	if err := s.call("tools", &n, o); err != nil {
		return host.Need{State: "failed", Detail: err.Error()}
	}
	return n
}

// Github's progress comes back as a call of the test's, while the read is under way.
func (s bSetup) Github(f func(detail string)) host.Need {
	nextProg++
	id := nextProg
	progress[id] = f
	defer delete(progress, id)
	var n host.Need
	if err := s.call("github", &n, id); err != nil {
		return host.Need{State: "failed", Detail: err.Error()}
	}
	return n
}
func (s bSetup) RecheckPerson() { s.call("recheckPerson", nil) }

var _ host.Setup = bSetup{}
