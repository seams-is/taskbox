package service

import (
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/nets"
)

// Machines (machines.ts): the one a command names, by id or name; and the Macs on this network, to pick one to pair
// with: the network's own list, macOS machines only, never this Mac, each marked paired or not, and asked /v1/hello
// where it is online. Two machines with one name are two rows, never merged.

// Resolve is the machine typed names: this one or a ready one, by id, or by name when only one has it; else why.
func Resolve(m *engine.Model, typed string) (id, name, why string) {
	var ready []*engine.Machine
	for p := range m.Machines.Values() {
		if p.State == "ready" {
			ready = append(ready, p)
		}
	}
	t := strings.TrimSpace(typed)
	if t == m.Self.ID || strings.EqualFold(t, m.Self.Name) {
		return m.Self.ID, m.Self.Name, ""
	}
	var hits []*engine.Machine
	for _, p := range ready {
		if p.ID == t || strings.EqualFold(p.Name, t) {
			hits = append(hits, p)
		}
	}
	if len(hits) == 1 {
		return hits[0].ID, hits[0].Name, ""
	}
	if len(hits) > 0 {
		ids := make([]string, len(hits))
		for i, p := range hits {
			ids[i] = p.ID
		}
		return "", "", copy.Say("machines.same-name", "name", t, "ids", strings.Join(ids, ", "))
	}
	return "", "", copy.Say("cli.no-mac", "mac", t)
}

// MacRow is one Mac on the network, to pick one to pair with.
type MacRow struct {
	Name     string `json:"name"`
	Address  any    `json:"address"` // its address, or null
	Online   bool   `json:"online"`
	LastSeen int64  `json:"lastSeen,omitempty"`
	Paired   bool   `json:"paired"`
	Taskbox  string `json:"taskbox,omitempty"`
	Why      string `json:"why,omitempty"`
	address  string
}

// MacList is the network's Macs, or why they couldn't be read.
type MacList struct {
	OK    bool
	Macs  []MacRow
	Local bool
	Why   string
}

func (l MacList) obj() js.Obj {
	if !l.OK {
		return js.Obj{{K: "ok", V: false}, {K: "why", V: l.Why}}
	}
	macs := l.Macs
	if macs == nil {
		macs = []MacRow{}
	}
	o := js.Obj{{K: "ok", V: true}, {K: "macs", V: macs}}
	if l.Local {
		o = append(o, js.KV{K: "local", V: true})
	}
	return o
}

// Known is what this Mac knows of its paired Macs: their names, and the addresses (or names) they answer at.
type Known struct{ Names, Addresses []string }

// Hello is what a Mac's taskbox said to hello.
type Hello struct {
	Name    any
	Install any
}

var (
	bracketed = regexp.MustCompile(`^\[(.*)\](:\d+)?$`)
	withPort  = regexp.MustCompile(`^([^:]+):\d+$`)
)

func isIP(s string) bool {
	_, err := netip.ParseAddr(s)
	return err == nil && !strings.Contains(s, "%")
}

// label is "100.64.0.2:47821", a full MagicDNS name, or "mac-b" to what it names: an address or a first label.
func label(a string) string {
	h := strings.ToLower(strings.TrimSpace(a))
	h = bracketed.ReplaceAllString(h, "$1")
	h = withPort.ReplaceAllString(h, "$1")
	h = strings.TrimSuffix(h, ".")
	if isIP(h) {
		return h
	}
	return strings.Split(h, ".")[0]
}

func taskboxOf(h *Hello) string {
	switch {
	case h == nil:
		return ""
	case h.Install == "installed":
		return "installed"
	case h.Install == "setting-up":
		return "setting-up"
	}
	return "not-set-up"
}

// localeCompare orders names as String.prototype.localeCompare does for the names Macs have: letters by letter,
// case only breaking ties (lower first).
func localeCompare(a, b string) int {
	if c := strings.Compare(strings.ToLower(a), strings.ToLower(b)); c != 0 {
		return c
	}
	return -strings.Compare(a, b)
}

// MacsOf is the network's read to rows. answers nil lists every one, to ask.
func MacsOf(t nets.NetworkRead, known Known, answers map[string]*Hello) MacList {
	if !t.OK {
		if t.Why == nets.WhyAbsent {
			return MacList{Why: copy.Say("macs.no-tailscale")}
		}
		if t.Detail != "" {
			return MacList{Why: copy.Say("macs.unread-why", "why", t.Detail)}
		}
		return MacList{Why: copy.Say("macs.unread")}
	}
	if !t.State.Running {
		if t.State.State != "" {
			return MacList{Why: copy.Say("macs.not-connected-why", "state", t.State.State)}
		}
		return MacList{Why: copy.Say("macs.not-connected")}
	}
	addrs := map[string]bool{}
	for _, a := range known.Addresses {
		addrs[label(a)] = true
	}
	names := map[string]bool{}
	for _, n := range known.Names {
		names[strings.ToLower(n)] = true
	}
	rows := []MacRow{}
	for _, p := range t.State.Machines {
		if (p.OS != "macOS" && p.OS != nets.BonjourOS) || p.Name == "" {
			continue
		}
		if p.ID == t.State.SelfID || (p.Address != "" && p.Address == t.State.Self) {
			continue
		}
		var said *Hello
		if p.Address != "" && answers != nil {
			said = answers[p.Address]
		}
		name := p.Name
		if t.State.Local {
			name = nets.AdvertBase(p.Name)
		}
		saidName, named := "", false
		if said != nil {
			saidName, named = said.Name.(string)
		}
		paired := (p.Address != "" && addrs[p.Address]) || addrs[strings.ToLower(name)] || (named && names[strings.ToLower(saidName)])
		// Found nearby, it is listed once its hello answered with the name it advertised.
		if t.State.Local && answers != nil && !paired && (!named || !strings.EqualFold(saidName, name)) {
			continue
		}
		why := ""
		switch {
		case paired:
			why = copy.Say("macs.paired")
		case !p.Online:
			why = copy.Say("macs.offline")
		case p.Address == "":
			why = copy.Say("macs.no-ipv4")
		}
		var addr any
		if p.Address != "" {
			addr = p.Address
		}
		rows = append(rows, MacRow{Name: name, Address: addr, address: p.Address, Online: p.Online, LastSeen: p.LastSeen, Paired: paired, Taskbox: taskboxOf(said), Why: why})
	}
	rank := func(r MacRow) int {
		if r.Paired {
			return 2
		}
		if r.Why != "" {
			return 1
		}
		return 0
	}
	b2i := func(b bool) int {
		if b {
			return 1
		}
		return 0
	}
	slices.SortStableFunc(rows, func(a, b MacRow) int {
		if d := rank(a) - rank(b); d != 0 {
			return d
		}
		if c := localeCompare(a.Name, b.Name); c != 0 {
			return c
		}
		return b2i(b.Online) - b2i(a.Online)
	})
	if t.State.Local {
		if answers != nil && len(rows) > nets.BonjourMax {
			rows = rows[:nets.BonjourMax]
		}
		return MacList{OK: true, Macs: rows, Local: true}
	}
	return MacList{OK: true, Macs: rows}
}

// HelloAtOnce is how many hellos a macs read sends at a time.
const HelloAtOnce = 8

// ListMacs is the one read with side effects: the network's list, then hello to each Mac that could be picked, in
// the network's order, HelloAtOnce at a time, until wait comes: one not answered by then shows as not answering,
// and its answer, kept by keptHello, shows at the next read. Called holding the loop.
func ListMacs(l *agent.Loop, read func() nets.NetworkRead, hello func(address string) *agent.Future[*Hello], known Known, wait *agent.Future[struct{}]) MacList {
	t := read()
	first := MacsOf(t, known, nil)
	if !first.OK || !t.OK {
		return first
	}
	open := map[string]bool{}
	for _, m := range first.Macs {
		if !m.Paired && m.Online && m.address != "" {
			open[m.address] = true
		}
	}
	var ask []string
	for _, m := range t.State.Machines {
		if m.Address != "" && open[m.Address] && !slices.Contains(ask, m.Address) {
			ask = append(ask, m.Address)
		}
	}
	answers := map[string]*Hello{}
	late := false
	if wait != nil {
		l.Go(func() { wait.Wait(); late = true })
	}
	next := 0
	workers := make([]*agent.Future[struct{}], min(HelloAtOnce, len(ask)))
	for i := range workers {
		workers[i] = agent.Spawn(l, func() struct{} {
			for !late && next < len(ask) {
				a := ask[next]
				next++
				got := hello(a)
				var h *Hello
				if wait == nil {
					h = got.Wait()
				} else {
					race := agent.NewFuture[*Hello](l)
					l.Go(func() { race.Resolve(got.Wait()) })
					l.Go(func() { wait.Wait(); race.Resolve(nil) })
					h = race.Wait()
				}
				if h != nil {
					answers[a] = h
				}
			}
			return struct{}{}
		})
	}
	agent.All(workers)
	return MacsOf(t, known, answers)
}

// HelloKeptMs and HelloFailedKeptMs: how long an address's hello is kept, answered or not.
const (
	HelloKeptMs       = 30_000
	HelloFailedKeptMs = 4_000
)

// keptHello keeps each address's hello a while, so Add a Mac's read every 5 s dials each seldom. hello's result
// is taskbox's answer, or nil for none (no answer, or not taskbox's). Called holding the loop.
func keptHello(l *agent.Loop, hello func(address string) *Hello, now func() int64) func(address string) *agent.Future[*Hello] {
	type entry struct {
		until int64
		got   *agent.Future[*Hello]
	}
	var mu sync.Mutex
	kept := map[string]*entry{}
	return func(address string) *agent.Future[*Hello] {
		t := now()
		mu.Lock()
		defer mu.Unlock()
		for a, k := range kept {
			if t >= k.until {
				delete(kept, a)
			}
		}
		if k := kept[address]; k != nil {
			return k.got
		}
		e := &entry{until: t + HelloKeptMs}
		e.got = agent.Spawn(l, func() *Hello {
			h := hello(address)
			if h == nil {
				mu.Lock()
				e.until = min(e.until, now()+HelloFailedKeptMs)
				mu.Unlock()
			}
			return h
		})
		kept[address] = e
		return e.got
	}
}
