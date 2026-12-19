// Spike (not for merge): a port of the engine's item rows (src/engine/tables.ts W2, W2.x, W6, W8, W10, W11-W13)
// and the step loop around them (src/engine/engine.ts): an event fires one declared row, then every tick row
// whose guard passes, in rounds, on a copy of the model; an invariant that breaks refuses the whole step.
package main

import (
	"fmt"
	"maps"
	"slices"
)

const (
	second     = int64(1000)
	minute     = 60 * second
	hour       = 60 * minute
	startMS    = 45 * minute
	runLeaseMS = 3 * minute
	jobMaxMS   = 24 * hour
	endingMS   = 15 * minute
	recentMS   = 24 * hour
	recentMax  = 200
)

type Ending struct {
	To     string `json:"to"`
	Reason string `json:"reason"`
}

type Item struct {
	ID        string  `json:"id"`
	Kind      string  `json:"kind"`
	Shape     string  `json:"shape"`
	MemoryGB  int     `json:"memoryGB"`
	Rank      *int    `json:"rank,omitempty"`
	State     string  `json:"state"`
	Holder    string  `json:"holder"`
	From      string  `json:"from"`
	QueuedAt  int64   `json:"queuedAt"`
	Since     int64   `json:"since"`
	Lease     int64   `json:"lease,omitempty"`
	Deadline  int64   `json:"deadline,omitempty"`
	Ran       bool    `json:"ran"`
	StartedAt int64   `json:"startedAt,omitempty"`
	VM        string  `json:"vm,omitempty"`
	Ending    *Ending `json:"ending,omitempty"`
	Reason    string  `json:"reason,omitempty"`
}

type Model struct {
	Self      struct{ Name string; UID int }
	Install   struct{ State, Version string }
	Admission struct {
		State      string
		Generation int
	}
	Items    map[string]*Item
	Offers   struct{ VM, Host, Github bool }
	Caps     map[string]int
	RAMGB    int
	Failing  []string
}

// A deep copy: items are copied as each row changes them would be, so a refused step leaves m as it was.
func (m *Model) copy() *Model {
	n := *m
	n.Items = make(map[string]*Item, len(m.Items))
	for k, v := range m.Items {
		c := *v
		if v.Ending != nil {
			e := *v.Ending
			c.Ending = &e
		}
		n.Items[k] = &c
	}
	n.Caps = maps.Clone(m.Caps)
	n.Failing = slices.Clone(m.Failing)
	return &n
}

type By struct {
	Mac    string `json:"mac"`
	At     int64  `json:"at"`
	Person bool   `json:"person"`
}

type Event struct {
	Type   string `json:"type"`
	By     *By    `json:"by,omitempty"`
	Item   *Item  `json:"item,omitempty"` // submit's spec
	ID     string `json:"id,omitempty"`
	Result string `json:"result,omitempty"`
}

type Effect struct {
	Do string `json:"do"`
	ID string `json:"id,omitempty"`
	VM string `json:"vm,omitempty"`
}

type ctx struct {
	m   *Model
	e   Event
	now int64
	key string
	out *[]Effect
}

func (c *ctx) item() *Item { return c.m.Items[c.key] }
func (c *ctx) who() string {
	if c.e.By != nil {
		return c.e.By.Mac
	}
	return ""
}

type row struct {
	id    string
	on    []string
	from  []string
	to    string
	guard func(*ctx) string // "" passes
	run   func(*ctx)
}

var finals = []string{"done", "failed", "cancelled", "denied"}
var actives = []string{"starting", "running", "ending"}

func isFinal(s string) bool  { return slices.Contains(finals, s) }
func isActive(s string) bool { return slices.Contains(actives, s) }

func vmBudgetGB(ram int) int { return max(0, ram-max(4, (ram+3)/4)) }

// room: computed.ts load + room, for the item rows' kinds.
func room(m *Model, kind string, mem int) string {
	var macos, linux, host, used int
	for _, i := range m.Items {
		if isActive(i.State) {
			switch i.Kind {
			case "macos":
				macos++
			case "linux":
				linux++
			default:
				host++
			}
			used += i.MemoryGB
		}
	}
	per := host
	switch kind {
	case "macos":
		per = macos
	case "linux":
		per = linux
	}
	if kind == "macos" && macos >= 2 {
		return "macOS full"
	}
	if used+mem > vmBudgetGB(m.RAMGB) {
		return "memory full"
	}
	if per >= m.Caps[kind] {
		return kind + " full"
	}
	return ""
}

func canStart(m *Model, it *Item) string {
	if m.Install.State != "installed" {
		return "waiting for setup"
	}
	if m.Admission.State == "paused" {
		return "paused"
	}
	if len(m.Failing) > 0 {
		return "this Mac is failing"
	}
	if (it.Kind == "host" && !m.Offers.Host) || (it.Kind != "host" && !m.Offers.VM) {
		return "not offered here"
	}
	return room(m, it.Kind, it.MemoryGB)
}

func toEnding(c *ctx, to, reason string) {
	it := c.item()
	it.Ending = &Ending{To: to, Reason: reason}
	it.Lease = c.now + endingMS
	*c.out = append(*c.out, Effect{Do: "clean-up", ID: it.ID})
}
func finish(c *ctx, reason string) { c.item().Reason = reason }
func pastLease(c *ctx) string {
	if it := c.item(); it.Lease != 0 && c.now > it.Lease {
		return ""
	}
	return "lease-current"
}
func endTo(to string) func(*ctx) string {
	return func(c *ctx) string {
		if e := c.item().Ending; e != nil && e.To == to {
			return ""
		}
		return "other-outcome"
	}
}

var rows = func() []row {
	r := []row{
		{id: "W2", on: []string{"submit"}, from: []string{"none"}, to: "waiting",
			run: func(c *ctx) {
				s := *c.e.Item
				c.m.Items[s.ID] = &Item{ID: s.ID, Kind: s.Kind, Shape: s.Shape, MemoryGB: s.MemoryGB, Rank: s.Rank, State: "waiting", Holder: c.m.Self.Name, From: c.who(), QueuedAt: c.now, Since: c.now}
			}},
		{id: "W2.x", on: []string{"submit"}, from: []string{"asking", "waiting", "starting", "running", "ending", "done", "failed", "cancelled", "denied"}, to: "",
			guard: func(c *ctx) string {
				if c.item().From == c.who() {
					return ""
				}
				return fmt.Sprintf("The id %s is taken.", c.key)
			}},
		{id: "W6", on: []string{"tick"}, from: []string{"waiting"}, to: "starting",
			guard: func(c *ctx) string { return canStart(c.m, c.item()) },
			run: func(c *ctx) {
				it := c.item()
				it.StartedAt = c.now
				it.Lease = c.now + startMS
				it.Reason = ""
				if it.Kind != "host" {
					it.VM = "tb-" + it.ID
				}
				*c.out = append(*c.out, Effect{Do: "start-item", ID: it.ID, VM: it.VM})
			}},
		{id: "W8", on: []string{"item-up"}, from: []string{"starting"}, to: "running",
			run: func(c *ctx) {
				it := c.item()
				it.Ran = true
				it.Lease = c.now + runLeaseMS
				if it.Shape == "job" {
					it.Deadline = c.now + jobMaxMS
				}
			}},
		{id: "W9", on: []string{"tick"}, from: []string{"starting"}, to: "ending", guard: pastLease, run: func(c *ctx) { toEnding(c, "failed", "prestart") }},
		{id: "W10", on: []string{"item-finished"}, from: []string{"running"}, to: "ending", run: func(c *ctx) { toEnding(c, "done", c.e.Result) }},
		{id: "W10", on: []string{"tick"}, from: []string{"running"}, to: "ending", guard: pastLease, run: func(c *ctx) { toEnding(c, "failed", "timed-out") }},
	}
	for n, id := range []string{"W11", "W12", "W13"} {
		to := []string{"done", "failed", "cancelled"}[n]
		r = append(r,
			row{id: id, on: []string{"cleaned-up"}, from: []string{"ending"}, to: to, guard: endTo(to), run: func(c *ctx) { finish(c, c.item().Ending.Reason) }},
			row{id: id, on: []string{"tick"}, from: []string{"ending"}, to: to,
				guard: func(c *ctx) string {
					if w := endTo(to)(c); w != "" {
						return w
					}
					return pastLease(c)
				},
				run: func(c *ctx) {
					if vm := c.item().VM; vm != "" {
						*c.out = append(*c.out, Effect{Do: "force-stop", VM: vm})
					}
					finish(c, c.item().Ending.Reason)
				}})
	}
	return r
}()

func stateOf(m *Model, key string) string {
	if it, ok := m.Items[key]; ok {
		return it.State
	}
	return "none"
}

// W6's order: best class first, then oldest.
func itemOrder(a, b *Item) int {
	ra, rb := 1_000_000_000, 1_000_000_000
	if a.Rank != nil {
		ra = *a.Rank
	}
	if b.Rank != nil {
		rb = *b.Rank
	}
	switch {
	case ra != rb:
		return ra - rb
	case a.QueuedAt != b.QueuedAt:
		if a.QueuedAt < b.QueuedAt {
			return -1
		}
		return 1
	case a.ID < b.ID:
		return -1
	}
	return 1
}

type Result struct {
	Model   *Model
	Effects []Effect
	Fired   []string
	Refused string
}

type stop struct{ why string }

func Step(m *Model, e Event, now int64) (res Result) {
	if e.By != nil && e.By.Mac != m.Self.Name {
		return Result{Model: m, Refused: "not paired"}
	}
	draft := m
	var out []Effect
	var fired []string
	moved := map[string]bool{}
	fire := func(r *row, key string) {
		if draft == m {
			draft = m.copy()
		}
		c := &ctx{m: draft, e: e, now: now, key: key, out: &out}
		fired = append(fired, r.id+"("+key+")")
		if r.run != nil {
			r.run(c)
		}
		if r.to != "" {
			it := draft.Items[key]
			if it.State != r.to {
				it.Since = now
			}
			it.State = r.to
		}
		moved[key] = true
	}
	defer func() {
		if x := recover(); x != nil {
			s, ok := x.(stop)
			if !ok {
				panic(x)
			}
			res = Result{Model: m, Refused: s.why}
		}
	}()
	if e.Type != "tick" {
		key := e.ID
		if e.Item != nil {
			key = e.Item.ID
		}
		cur := stateOf(draft, key)
		var first string
		found := false
		for i := range rows {
			r := &rows[i]
			if !slices.Contains(r.on, e.Type) || !slices.Contains(r.from, cur) {
				continue
			}
			found = true
			why := ""
			if r.guard != nil {
				why = r.guard(&ctx{m: draft, e: e, now: now, key: key, out: &out})
			}
			if why == "" {
				fire(r, key)
				first = ""
				break
			}
			if first == "" {
				first = why
			}
		}
		if !found {
			panic(stop{fmt.Sprintf("No row takes %s from %s.", e.Type, cur)})
		}
		if first != "" {
			panic(stop{first})
		}
	}
	// The tick rows, in rounds, until none fires: each walks the items in its from states as the round began, and
	// any that moved since, in W6's order.
	for rounds := 0; ; rounds++ {
		if rounds > 20 {
			panic(stop{"The engine didn't settle."})
		}
		byState := map[string][]*Item{}
		for _, it := range draft.Items {
			byState[it.State] = append(byState[it.State], it)
		}
		clear(moved)
		n := 0
		for i := range rows {
			r := &rows[i]
			if !slices.Contains(r.on, "tick") {
				continue
			}
			seen := map[string]bool{}
			var todo []*Item
			for _, s := range r.from {
				for _, it := range byState[s] {
					if !seen[it.ID] {
						seen[it.ID] = true
						todo = append(todo, it)
					}
				}
			}
			for id := range moved {
				if it := draft.Items[id]; it != nil && !seen[id] {
					seen[id] = true
					todo = append(todo, it)
				}
			}
			slices.SortFunc(todo, itemOrder)
			for _, it := range todo {
				key := it.ID
				if !slices.Contains(r.from, stateOf(draft, key)) {
					continue
				}
				c := &ctx{m: draft, e: e, now: now, key: key, out: &out}
				if r.guard == nil || r.guard(c) == "" {
					fire(r, key)
					n++
				}
			}
		}
		if n == 0 {
			break
		}
	}
	if broken := checkInvariants(m, draft); broken != "" {
		return Result{Model: m, Refused: "It would break " + broken}
	}
	return Result{Model: draft, Effects: out, Fired: fired}
}

// Two of the invariants (invariants.ts): every item is held here, and taskbox's VMs fit the memory budget.
func checkInvariants(prev, m *Model) string {
	used := 0
	for _, it := range m.Items {
		if it.Holder != m.Self.Name {
			return "1: one writer per fact"
		}
		if isActive(it.State) {
			used += it.MemoryGB
		}
	}
	if used > vmBudgetGB(m.RAMGB) && used > 0 {
		return "5: memory"
	}
	return ""
}

// shownItems (view.ts): every open item, and the last day's finished ones, newest first, at most recentMax.
func shownItems(m *Model, now int64) (shown []*Item, older int) {
	var finished []*Item
	for _, i := range m.Items {
		if isFinal(i.State) {
			finished = append(finished, i)
		}
	}
	slices.SortFunc(finished, func(a, b *Item) int {
		if a.Since != b.Since {
			if b.Since > a.Since {
				return 1
			}
			return -1
		}
		if a.ID < b.ID {
			return 1
		}
		return -1
	})
	recent := map[string]bool{}
	for _, i := range finished {
		if len(recent) >= recentMax {
			break
		}
		if now-i.Since < recentMS {
			recent[i.ID] = true
		}
	}
	for _, i := range m.Items {
		if !isFinal(i.State) || recent[i.ID] {
			shown = append(shown, i)
		}
	}
	return shown, len(finished) - len(recent)
}

func waitingFor(m *Model, it *Item) string {
	if it.State != "waiting" {
		return it.Reason
	}
	if why := canStart(m, it); why != "" {
		return why
	}
	return "Starting next."
}
