package engine

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

// StepContext is what an invariant judges a step's result against: the model before, the time, the event and
// the effects. Loading: a saved state is being read (CheckLoaded).
type StepContext struct {
	Prev    *Model
	Now     int64
	Event   *Event
	Effects []Effect
	Loading bool
}

// Broken is an invariant a model breaks: its number and why.
type Broken struct {
	N    int    `json:"n"`
	Text string `json:"text"`
}

// Invariant is one of the rules every step's result keeps. Timed: it can fail only because time passed, which a
// tick row puts right in the very next step, so a state read from disk isn't judged by it.
type Invariant struct {
	N     int
	Name  string
	Timed bool
	Check func(m *Model, c *StepContext) string
}

var tableProblems []string

func started(prev, next *Model) bool {
	for i := range next.Items.Values() {
		if i.State == "starting" || i.State == "running" {
			if p := stateOf(prev, "item", i.ID); p != "starting" && p != "running" && p != "ending" {
				return true
			}
		}
	}
	return false
}

func newWarm(prev, next *Model) bool {
	for _, v := range next.Warm.Keys() {
		if !prev.Warm.Has(v) {
			return true
		}
	}
	return false
}

func newServices(prev, next *Model) bool {
	for _, id := range next.Services.Keys() {
		if !prev.Services.Has(id) {
			return true
		}
	}
	return false
}

// tookRoom: W6 starts, new warm VMs and new services take room. A warm VM GitHub hands a job already held its room.
func tookRoom(prev, next *Model) bool {
	for i := range next.Items.Values() {
		if i.State == "starting" && stateOf(prev, "item", i.ID) != "starting" {
			return true
		}
	}
	return newWarm(prev, next) || newServices(prev, next)
}

func sameJSON(a, b *Model) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}

// INVARIANTS are the rules (docs/state-machine.md), as checks.
var INVARIANTS = []Invariant{
	{N: 1, Name: "One writer per fact", Check: func(m *Model, c *StepContext) string {
		if len(m.extra) > 0 {
			return say("invariant.computed-stored", "keys", strings.Join(m.extra, ", "))
		}
		if m.Machines.Has(m.Self.ID) {
			return say("invariant.self-paired")
		}
		for id, p := range m.Machines.All() {
			if p.ID != id || (p.Key != "" && MachineID(p.Key) != id) {
				return say("invariant.machine-id", "id", id)
			}
		}
		return ""
	}},
	{
		// An item or service leaves the model only through B.prune: finished, and past its 30 days or (an item)
		// among the oldest beyond the 5,000 kept.
		N: 2, Name: "An item runs at most once", Check: func(m *Model, c *StepContext) string {
			var oldestKept *Item
			looked := false
			overCap := func(p *Item) bool {
				if !looked {
					looked = true
					var kept []*Item
					for i := range m.Items.Values() {
						if IsFinal(i.State) {
							kept = append(kept, i)
						}
					}
					if len(kept) >= KEPT_MAX {
						oldestKept = kept[0]
						for _, i := range kept[1:] {
							if oldestFirst(i, oldestKept) < 0 {
								oldestKept = i
							}
						}
					}
				}
				return oldestKept != nil && oldestFirst(p, oldestKept) < 0
			}
			for p := range c.Prev.Items.Values() {
				i := m.Items.At(p.ID)
				if i == nil && !IsFinal(p.State) {
					return say("invariant.vanished", "id", p.ID, "state", p.State)
				}
				if i == nil && c.Now-p.Since <= KEPT_MS && !overCap(p) {
					return say("invariant.vanished-early", "id", p.ID, "max", KEPT_MAX)
				}
				if i == nil {
					continue
				}
				if IsFinal(p.State) && (i.State != p.State || i.Reason != p.Reason) {
					return say("invariant.left-final", "id", p.ID, "state", p.State)
				}
				if p.Ran && !i.Ran {
					return say("invariant.forgot-ran", "id", p.ID)
				}
			}
			for i := range m.Items.Values() {
				if i.Ran && (i.State == "waiting" || i.State == "starting") {
					return say("invariant.runs-again", "id", i.ID)
				}
			}
			// A service ends once: closed or failed stays so, and it never comes back.
			for p := range c.Prev.Services.Values() {
				s := m.Services.At(p.ID)
				if s == nil && (IsOpenService(p.State) || c.Now-p.Since <= KEPT_MS) {
					return say("invariant.vanished-service", "id", p.ID)
				}
				if s == nil {
					continue
				}
				if !IsOpenService(p.State) && (s.State != p.State || s.Reason != p.Reason) {
					return say("invariant.left-final", "id", p.ID, "state", p.State)
				}
			}
			return ""
		},
	},
	{N: 3, Name: "A paused Mac admits nothing new", Check: func(m *Model, c *StepContext) string {
		if m.Admission.State == "paused" && (started(c.Prev, m) || newWarm(c.Prev, m) || newServices(c.Prev, m)) {
			return say("invariant.started-paused")
		}
		return ""
	}},
	{N: 4, Name: "Only Installed admits", Check: func(m *Model, c *StepContext) string {
		st := m.Install.State
		if (started(c.Prev, m) || newWarm(c.Prev, m) || newServices(c.Prev, m)) && st != "installed" {
			return say("invariant.started-while", "state", st)
		}
		n, busy := 0, false
		for i := range m.Items.Values() {
			if !IsFinal(i.State) {
				n++
				busy = busy || i.State != "ending"
			}
		}
		for s := range m.Services.Values() {
			if IsOpenService(s.State) {
				n++
				busy = busy || s.State != "closing"
			}
		}
		if (st == "not-installed" || st == "setting-up") && n > 0 {
			return say("invariant.open-while", "n", n, "state", st)
		}
		if st == "removing" && busy {
			return say("invariant.removing-open")
		}
		return ""
	}},
	{N: 6, Name: "Capacity is never exceeded", Check: func(m *Model, c *StepContext) string {
		l := load(m)
		ours := 0
		for i := range m.Items.Values() {
			if IsActive(i.State) {
				ours++
			}
		}
		if l.WholeMac && ours+m.Warm.Len() > 1 {
			return say("invariant.whole-mac-not-alone")
		}
		if l.PerKind[0] > MACOS_VM_LIMIT {
			return say("invariant.macos-vms", "n", l.PerKind[0])
		}
		for k, kind := range WORK_KINDS {
			if l.PerKind[k] > m.Settings.Caps.Of(kind) {
				return say("invariant.over-cap", "kind", kind)
			}
		}
		// A start must have fitted with everything else that runs, outside VMs included.
		if tookRoom(c.Prev, m) && (l.MacosVms > MACOS_VM_LIMIT || l.MemoryGB > vmBudgetGB(m.Facts.RamGB)) {
			return say("invariant.over-room")
		}
		return ""
	}},
	{N: 7, Name: "Silence is never success", Check: func(m *Model, c *StepContext) string {
		for i := range m.Items.Values() {
			if IsActive(i.State) && i.Lease == nil {
				return say("invariant.no-lease", "id", i.ID, "state", i.State)
			}
		}
		for s := range m.Services.Values() {
			if IsOpenService(s.State) && s.Lease == nil {
				return say("invariant.no-lease", "id", s.ID, "state", s.State)
			}
		}
		e := c.Event
		if e.Type == "service-lost" {
			if s := m.Services.At(e.ID); s != nil {
				to := s.State
				if s.Ending != nil {
					to = s.Ending.To
				}
				if to != "failed" {
					return say("invariant.lost-not-failing", "id", s.ID)
				}
			}
		}
		for i := range m.Items.Values() {
			if p := c.Prev.Items.At(i.ID); i.State == "done" && (p == nil || (p.State != "done" && (p.Ending == nil || p.Ending.To != "done"))) {
				return say("invariant.done-unrun", "id", i.ID)
			}
		}
		// A VM, runner or process that ended by itself is lost: it ends Failed, never Done or still Running.
		if e.Type == "item-lost" {
			if i := m.Items.At(e.ID); i != nil && !(i.State == "ending" && i.Ending != nil && i.Ending.To == "failed") && !(i.State == "failed" && strings.HasPrefix(i.Reason, "lost: ")) {
				return say("invariant.lost-not-failing", "id", i.ID)
			}
		}
		for i := range m.Items.Values() {
			reason, to := i.Reason, i.State
			if i.Ending != nil {
				reason, to = i.Ending.Reason, i.Ending.To
			}
			if strings.HasPrefix(reason, "lost: ") && to == "done" {
				return say("invariant.lost-done", "id", i.ID)
			}
		}
		return ""
	}},
	{N: 8, Name: "No state needs the terminal or an admin command to leave", Check: func(m *Model, c *StepContext) string {
		if len(tableProblems) > 0 {
			return tableProblems[0]
		}
		return ""
	}},
	{N: 9, Name: "Every change is signed", Check: func(m *Model, c *StepContext) string {
		e := c.Event
		if !e.IsCommand() || e.By.Machine == m.Self.ID || sameJSON(m, c.Prev) {
			return ""
		}
		p := c.Prev.Machines.At(e.By.Machine)
		if p != nil && p.State == "ready" && p.Key == e.By.Key {
			return ""
		}
		mac := e.By.Machine
		if p != nil {
			mac = p.Name
		}
		return say("invariant.unsigned", "mac", mac)
	}},
	{N: 10, Name: "No secrets holds at both ends", Check: func(m *Model, c *StepContext) string {
		for i := range m.Items.Values() {
			if !c.Prev.Items.Has(i.ID) && i.Secrets && (i.NoSecrets || m.Settings.Offers.NoSecrets) {
				return say("invariant.secrets", "id", i.ID)
			}
		}
		return ""
	}},
	{N: 11, Name: "One account per Mac", Check: func(m *Model, c *StepContext) string {
		if a := c.Prev.Install.Account; a != nil && a.UID != m.Self.UID && c.Event.Type != "set-up-again" && !sameJSON(m, c.Prev) {
			return say("invariant.other-account")
		}
		return ""
	}},
	{N: 12, Name: "taskbox changes no macOS settings", Check: func(m *Model, c *StepContext) string {
		for _, e := range c.Effects {
			if !has(EFFECTS, e.Do) {
				return e.Do
			}
		}
		return ""
	}},
	{N: 14, Name: "Every state is visible on every paired Mac", Timed: true, Check: func(m *Model, c *StepContext) string {
		for p := range m.Machines.Values() {
			if p.State != "ready" {
				continue
			}
			r := Reach(p, &m.Facts, c.Now)
			h := PeerHeadline(p, &m.Facts, c.Now)
			if h == nil {
				return say("invariant.no-headline", "mac", p.Name)
			}
			if r == "stale" && h.AsOf == nil {
				return say("invariant.stale-no-age", "mac", p.Name)
			}
		}
		return ""
	}},
	{N: 15, Name: "A service never outlives its lifetime", Timed: true, Check: func(m *Model, c *StepContext) string {
		for s := range m.Services.Values() {
			if !IsOpenService(s.State) {
				continue
			}
			if s.State != "closing" && c.Now >= s.Until {
				return say("invariant.past-time", "id", s.ID, "state", s.State)
			}
			// Judged when its time is set or moved, never after.
			if p := c.Prev.Services.At(s.ID); (p == nil || s.Until != p.Until) && s.Until-c.Now > SERVICE_MAX_MS {
				return say("invariant.over-24h", "id", s.ID)
			}
		}
		return ""
	}},
	{N: 16, Name: "A tokened service is never on a no-secrets Mac", Check: func(m *Model, c *StepContext) string {
		for s := range m.Services.Values() {
			if IsOpenService(s.State) && s.Token && s.State != "closing" && (s.NoSecrets || m.Settings.Offers.NoSecrets) {
				return say("invariant.token-no-secrets", "id", s.ID)
			}
		}
		return ""
	}},
	{N: 17, Name: "Live needs a passing check", Timed: true, Check: func(m *Model, c *StepContext) string {
		for s := range m.Services.Values() {
			if s.State == "live" && (s.URL == "" || s.CheckedAt == nil || s.Lease == nil || c.Now > *s.Lease) {
				return say("invariant.live-unchecked", "id", s.ID)
			}
		}
		return ""
	}},
	{N: 18, Name: "A private job shows no content", Check: func(m *Model, c *StepContext) string {
		for p := range c.Prev.Items.Values() {
			if i := m.Items.At(p.ID); p.Private && i != nil && !i.Private {
				return say("invariant.not-private", "id", p.ID)
			}
		}
		for _, i := range status(m, c.Now, false).Items {
			if i.Private && (i.Step != "" || i.Text != "") {
				return say("invariant.private-shown", "id", i.ID)
			}
		}
		if e := c.Event; e.Type == "item-start-failed" {
			if it := m.Items.At(e.ID); it != nil && it.Private && e.Why != nil && *e.Why != "" && *e.Why != e.Reason && it.Ending != nil && it.Ending.Reason == *e.Why {
				return say("invariant.private-words", "id", it.ID)
			}
		}
		return ""
	}},
	{N: 19, Name: "Nothing times out for time the Mac slept", Timed: true, Check: func(m *Model, c *StepContext) string {
		e := c.Event
		if e.Type != "woke" {
			return ""
		}
		short := func(lease *int64, state, nState string, nLease *int64) bool {
			return lease != nil && nState == state && float64(deref(nLease)) < float64(*lease)+e.Slept
		}
		for p := range c.Prev.Items.Values() {
			if n := m.Items.At(p.ID); n != nil && short(p.Lease, p.State, n.State, n.Lease) {
				return say("invariant.sleep-lease", "id", p.ID, "state", p.State)
			}
		}
		for p := range c.Prev.Services.Values() {
			if n := m.Services.At(p.ID); n != nil && short(p.Lease, p.State, n.State, n.Lease) {
				return say("invariant.sleep-lease", "id", p.ID, "state", p.State)
			}
		}
		return ""
	}},
	{N: 20, Name: "Finished work is kept for its time, and no longer", Timed: true, Check: func(m *Model, c *StepContext) string {
		var done []*Item
		for i := range m.Items.Values() {
			if IsFinal(i.State) {
				done = append(done, i)
			}
		}
		if len(done) > KEPT_MAX {
			return say("invariant.kept-over", "n", len(done), "max", KEPT_MAX)
		}
		for _, i := range done {
			if c.Now-i.Since > KEPT_MS {
				return say("invariant.kept-old", "id", i.ID)
			}
		}
		for s := range m.Services.Values() {
			if !IsOpenService(s.State) && c.Now-s.Since > KEPT_MS {
				return say("invariant.kept-old", "id", s.ID)
			}
		}
		for _, i := range done {
			if !i.FilesGone && c.Now-i.Since > filesKeptMs(i) {
				return say("invariant.folder-old", "id", i.ID)
			}
		}
		told := map[string]bool{}
		for _, e := range c.Effects {
			if e.Do == "remove-folder" {
				told[e.ID] = true
			}
		}
		gone := func(id string, filesGone bool) bool {
			if filesGone || told[id] {
				return false
			}
			if n := m.Items.At(id); n != nil {
				return n.FilesGone
			}
			return !m.Services.Has(id)
		}
		for p := range c.Prev.Items.Values() {
			if gone(p.ID, p.FilesGone) {
				return say("invariant.folder-orphan", "id", p.ID)
			}
		}
		for p := range c.Prev.Services.Values() {
			if gone(p.ID, false) {
				return say("invariant.folder-orphan", "id", p.ID)
			}
		}
		return ""
	}},
	{N: 21, Name: "Setup goes in order", Check: func(m *Model, c *StepContext) string {
		if m.Install.State != "setting-up" {
			return ""
		}
		s := &m.Install.Setup
		for i, step := range SETUP_STEPS {
			if s[i].State == "pending" {
				continue
			}
			for _, b := range SETUP_AFTER[step] {
				if s.Step(b).State == "pending" {
					return say("invariant.setup-order", "step", step, "state", s[i].State, "before", b)
				}
			}
		}
		return ""
	}},
	{N: 22, Name: "Whole-Mac work is never in taskbox's own account", Check: func(m *Model, c *StepContext) string {
		w := m.Settings.WholeMac
		if a := m.Install.Account; w != nil && (w.UID == m.Self.UID || (a != nil && w.UID == a.UID)) {
			return say("invariant.whole-mac-own", "name", w.Name)
		}
		for i := range m.Items.Values() {
			if i.WholeMac && !c.Prev.Items.Has(i.ID) && w == nil {
				return say("invariant.whole-mac-none", "id", i.ID)
			}
		}
		return ""
	}},
	{N: 23, Name: "GitHub is connected only when a person here asks", Check: func(m *Model, c *StepContext) string {
		if t := m.Settings.Needs.Tools.State; has(CONNECTING, t) {
			return say("invariant.tools-connecting", "state", t)
		}
		g := &m.Settings.Needs.Github
		on := has(CONNECTING, g.State)
		if on != (g.Attempt != nil && g.Until != nil) {
			if on {
				return say("invariant.connect-unleased", "state", g.State)
			}
			return say("invariant.connect-stray", "state", g.State)
		}
		// Judged when the lease is set or moved, as for a service's time: never because the clock went back.
		pg := &c.Prev.Settings.Needs.Github
		if on && !c.Loading && !samePtr(g.Until, pg.Until) && *g.Until > c.Now+CONNECT_MS {
			return say("invariant.connect-long")
		}
		e := c.Event
		asked := e.Type == "connect-github" && e.IsCommand() && e.By.Machine == m.Self.ID
		for _, x := range c.Effects {
			if x.Do == "connect-github" && !asked {
				return say("invariant.connect-unasked")
			}
		}
		if g.State == "waiting-for-browser" && !samePtr(g.Attempt, pg.Attempt) && !asked {
			return say("invariant.connect-unasked")
		}
		return ""
	}},
	{N: 24, Name: "A paired Mac's approval key moves only by its own signed handover", Check: func(m *Model, c *StepContext) string {
		e := c.Event
		for p := range m.Machines.Values() {
			was := c.Prev.Machines.At(p.ID)
			if was == nil || was.State != "ready" || p.State != "ready" || was.PersonKey == p.PersonKey {
				continue
			}
			ok := e.Type == "hand-over" && e.Peer == p.ID && e.By != nil && e.By.Machine == p.ID && e.By.Key == was.Key && e.By.Person && e.Old == was.PersonKey && e.New == p.PersonKey
			if !ok {
				return say("invariant.person-key-swapped", "mac", p.Name)
			}
		}
		return ""
	}},
}

// CheckInvariants is every invariant m breaks, judged against the step that made it.
func CheckInvariants(m *Model, c StepContext) []Broken {
	out := []Broken{}
	for _, i := range INVARIANTS {
		if c.Loading && i.Timed {
			continue
		}
		if t := i.Check(m, &c); t != "" {
			out = append(out, Broken{i.N, t})
		}
	}
	return out
}

// CheckLoaded judges a state read from disk by what can't have changed while taskbox wasn't running: its shape.
func CheckLoaded(m *Model, now int64) []Broken {
	return CheckInvariants(m, StepContext{Prev: m, Now: now, Event: &Event{Type: "tick"}, Loading: true})
}

// CheckTables is invariant 8 over the tables: every stored state can be left by a person's one action or by
// itself, except the final ones, which are records; and every row names states its dimension has.
func CheckTables() []string {
	states := []struct {
		dim  string
		list []string
	}{{"install", INSTALL}, {"admission", ADMISSION}, {"item", ITEM}, {"service", SERVICE}, {"machine", MACHINE}, {"need", NEED_STATES}}
	known := map[string][]string{}
	for _, s := range states {
		known[s.dim] = s.list
	}
	out := []string{}
	for _, r := range ROWS {
		if k, ok := known[r.Dim]; ok {
			for _, f := range r.From {
				if f != "none" && !has(k, f) {
					out = append(out, say("invariant.unknown-state", "row", r.ID, "state", f))
				}
			}
		}
	}
	for _, s := range states {
		for _, st := range s.list {
			if (s.dim == "item" && IsFinal(st)) || (s.dim == "service" && !IsOpenService(st)) {
				continue
			}
			leaves := false
			for _, r := range ROWS {
				if r.Dim == s.dim && has(r.From, st) && r.To != st && r.To != KEEP && slices.ContainsFunc(r.On, func(t string) bool { return t != "cascade" }) {
					leaves = true
					break
				}
			}
			if !leaves {
				out = append(out, say("invariant.stuck", "dim", s.dim, "state", st))
			}
		}
	}
	return out
}
