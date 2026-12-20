package engine

import (
	"cmp"
	"slices"
	"strings"
	"sync/atomic"
)

// CODES: what a refusal or error is, for callers and the app to act on: stable, unlike its words.
var CODES = []string{"not-taskbox", "too-big", "not-for-here", "clock", "not-paired", "untrusted-key", "replayed", "still-pairing", "wrong-account", "here-only", "unknown-request", "bad-request", "pairing-busy", "no-approval-key", "needs-person", "busy", "not-shared"}

// Refusal is why a step wasn't taken: its words, a code when there is one, whether it is a bug, whether it is a
// late fact (expected, not a bug), and the state the event met.
type Refusal struct {
	Why  string `json:"why"`
	Code string `json:"code,omitempty"`
	Bug  bool   `json:"bug"`
	Late bool   `json:"late,omitempty"`
	From string `json:"from,omitempty"`
}

// Result is what a step gives: the model (the one given, if nothing changed), the effects, the rows that fired as
// "W6(job-1)", whether what Stored gives changed (the shell saves only then), and a refusal.
type Result struct {
	Model         *Model   `json:"model"`
	Effects       []Effect `json:"effects"`
	Fired         []string `json:"fired"`
	StoredChanged bool     `json:"storedChanged"`
	Refused       *Refusal `json:"refused,omitempty"`
}

// Create is a fresh model for this machine.
func Create(self Self, version string) *Model {
	if version == "" {
		version = "0.0.0"
	}
	return &Model{
		Self:      self,
		Install:   InstallRec{State: "not-installed", Version: version, Setup: freshSetup()},
		Admission: AdmissionRec{State: "open"},
		Settings:  Settings{Caps: Caps{Macos: 2, Linux: 2, Host: 1}, Needs: freshNeeds()},
		Facts:     Facts{VMs: []VM{}, Failing: []string{}, Network: Network{SelfOnline: true, Peers: map[string]bool{}}},
	}
}

// Scanned counts the guards checked by the rows a step runs on every instance: what the bench counts.
var Scanned atomic.Int64

// stop is a step's refusal raised from deep in a row (a cascade with no row, a guard that refuses it), caught
// at the step's boundary, as the TypeScript engine throws Stop.
type stop struct {
	why  string
	bug  bool
	code string
	late bool
}

type round struct {
	byState map[string][]*Item
	moved   map[string]bool
	order   []string // moved, in the order they moved
}

type stepper struct {
	orig, draft *Model
	e           *Event
	now         int64
	out         []Effect
	fired       []string
	items       *round
}

// Step takes one event at a time now and gives the new model and what the shell should do.
func Step(m *Model, e *Event, now int64) Result {
	if no := authorize(m, e, now); no != nil {
		return refuse(m, *no, e)
	}
	s := &stepper{orig: m, draft: m, e: e, now: now, out: []Effect{}, fired: []string{}}
	if r, ok := s.run(); !ok {
		return refuse(m, r, e)
	}
	if broken := CheckInvariants(s.draft, StepContext{Prev: m, Now: now, Event: e, Effects: s.out}); len(broken) > 0 {
		parts := make([]string, len(broken))
		for i, b := range broken {
			parts[i] = say("engine.invariant", "n", b.N, "text", b.Text)
		}
		return refuse(m, Refusal{Why: say("engine.would-break", "broken", strings.Join(parts, "; ")), Bug: true}, e)
	}
	return Result{Model: s.draft, Effects: s.out, Fired: s.fired, StoredChanged: len(s.fired) > 0 && !sameStored(s.draft, m)}
}

func (s *stepper) run() (r Refusal, ok bool) {
	defer func() {
		if x := recover(); x != nil {
			st, is := x.(stop)
			if !is {
				panic(x)
			}
			r, ok = Refusal{Why: st.why, Bug: st.bug, Code: st.code, Late: st.late}, false
		}
	}()
	// A start and a wake act on every instance their rows declare; any other event names one.
	switch s.e.Type {
	case "agent-started", "woke":
		s.all(s.e.Type)
	case "tick":
	default:
		s.one()
	}
	for rounds := 0; s.all("tick") > 0; {
		if rounds++; rounds > 20 {
			panic(stop{why: say("engine.unsettled"), bug: true})
		}
	}
	return Refusal{}, true
}

func (s *stepper) ctx(key string, data *Cascade) *Ctx {
	return &Ctx{m: s.draft, e: s.e, now: s.now, key: key, data: data, s: s}
}

// fire takes a row on one instance: the model is copied at the first fire, so guards that only read copy nothing.
func (s *stepper) fire(r *Row, key string, data *Cascade) {
	if s.draft == s.orig {
		s.draft = s.orig.Clone()
	}
	c := s.ctx(key, data)
	to := r.To
	switch {
	case r.ToFn != nil:
		to = r.ToFn(c)
	case to == KEEP:
		to = stateOf(s.draft, r.Dim, key)
	}
	if key != "" {
		s.fired = append(s.fired, r.ID+"("+key+")")
	} else {
		s.fired = append(s.fired, r.ID)
	}
	if r.Dim == "item" && s.items != nil && !s.items.moved[key] {
		s.items.moved[key] = true
		s.items.order = append(s.items.order, key)
	}
	if r.Run != nil {
		r.Run(c)
	}
	setState(s.draft, r.Dim, key, to, s.now)
}

// cascade fires another declared row: it must exist from the state the instance is in, with its guard passing.
func (s *stepper) cascade(id, key string, data *Cascade) {
	var r *Row
	for i := range ROWS {
		x := &ROWS[i]
		if x.ID == id && has(x.On, "cascade") && has(x.From, stateOf(s.draft, x.Dim, key)) {
			r = x
			break
		}
	}
	if r == nil {
		panic(stop{why: say("engine.cascade-no-row", "row", id, "key", key), bug: true})
	}
	if r.Guard != nil {
		if w := r.Guard(s.ctx(key, data)); w != nil {
			panic(stop{why: say("engine.cascade-refused", "row", id, "key", key, "why", w.Why), bug: true})
		}
	}
	s.fire(r, key, data)
}

func (s *stepper) check(r *Row, key string) int {
	Scanned.Add(1)
	if has(r.From, stateOf(s.draft, r.Dim, key)) && (r.Guard == nil || r.Guard(s.ctx(key, nil)) == nil) {
		s.fire(r, key, nil)
		return 1
	}
	return 0
}

// itemOrder: best class first, then oldest: the order W6 starts them in, with later ones backfilling.
func itemOrder(a, b *Item) int {
	ra, rb := 1e9, 1e9
	if a.Rank != nil {
		ra = *a.Rank
	}
	if b.Rank != nil {
		rb = *b.Rank
	}
	if c := cmp.Compare(ra, rb); c != 0 {
		return c
	}
	if c := cmp.Compare(a.QueuedAt, b.QueuedAt); c != 0 {
		return c
	}
	return strings.Compare(a.ID, b.ID)
}

// walkItems runs a row on items: in order, only the items in its from states as the round began and those that
// moved since, each checked again as it comes, just as a walk of every item would find them.
func (s *stepper) walkItems(r *Row) int {
	if s.items == nil {
		s.items = &round{byState: map[string][]*Item{}, moved: map[string]bool{}}
		for it := range s.draft.Items.Values() {
			s.items.byState[it.State] = append(s.items.byState[it.State], it)
		}
	}
	at := s.items
	seen := map[string]bool{}
	var todo []*Item
	add := func(id string) {
		if it := s.draft.Items.At(id); it != nil && !seen[id] {
			seen[id] = true
			todo = append(todo, it)
		}
	}
	for _, st := range r.From {
		for _, it := range at.byState[st] {
			add(it.ID)
		}
	}
	for _, id := range at.order {
		add(id)
	}
	slices.SortFunc(todo, itemOrder)
	n := 0
	for i := 0; i < len(todo); i++ {
		moved := len(at.order)
		n += s.check(r, todo[i].ID)
		// What a fire moved, and comes later in the order, is checked too, as the walk of every item would.
		if len(at.order) > moved {
			var after []*Item
			for _, id := range at.order {
				if it := s.draft.Items.At(id); it != nil && !seen[id] && itemOrder(it, todo[i]) > 0 {
					seen[id] = true
					after = append(after, it)
				}
			}
			if len(after) > 0 {
				rest := append(slices.Clone(todo[i+1:]), after...)
				slices.SortFunc(rest, itemOrder)
				todo = append(todo[:i+1], rest...)
			}
		}
	}
	return n
}

func (s *stepper) instances(dim string) []string {
	switch dim {
	case "service":
		return slices.Clone(s.draft.Services.Keys())
	case "warm":
		return slices.Clone(s.draft.Warm.Keys())
	case "machine":
		return slices.Clone(s.draft.Machines.Keys())
	case "setup":
		return SETUP_STEPS
	case "need":
		return NEEDS
	}
	return []string{""}
}

// all runs every row with this trigger, on every instance, whose guard passes. A row whose due time hasn't come,
// on the model as the step was given it, is skipped.
func (s *stepper) all(t string) int {
	n := 0
	s.items = nil
	for i := range ROWS {
		r := &ROWS[i]
		if !has(r.On, t) {
			continue
		}
		if r.Idle != nil && s.draft == s.orig && s.now <= r.Idle(s.orig) {
			continue
		}
		if r.Dim == "item" {
			n += s.walkItems(r)
			continue
		}
		for _, key := range s.instances(r.Dim) {
			n += s.check(r, key)
		}
	}
	return n
}

// one runs an event that names one instance: the first declared row from its state whose guard passes.
func (s *stepper) one() {
	e := s.e
	var rows []*Row
	for i := range ROWS {
		if has(ROWS[i].On, e.Type) {
			rows = append(rows, &ROWS[i])
		}
	}
	if len(rows) == 0 {
		panic(stop{why: say("engine.no-row", "type", e.Type), bug: true})
	}
	dim := rows[0].Dim
	key, ok := keyOf(dim, e)
	if !ok {
		panic(stop{why: say("engine.names-none", "type", e.Type, "dim", dim), bug: true})
	}
	cur := stateOf(s.draft, dim, key)
	var from []*Row
	for _, r := range rows {
		if has(r.From, cur) {
			from = append(from, r)
		}
	}
	if len(from) == 0 {
		if e.IsCommand() {
			panic(stop{why: notNow(s.draft, e, dim, key, cur)})
		}
		// A fact about something that has moved on since is a race the shell can't help: late, not a bug.
		late := dim == "machine" || dim == "need" || (dim == "warm" && cur == "none") || (dim == "item" && (cur == "ending" || IsFinal(cur))) || (dim == "service" && cur != "none" && cur != "starting" && cur != "live")
		if late {
			panic(stop{why: say("engine.late", "type", e.Type, "what", dim+" "+key, "state", cur), late: true})
		}
		panic(stop{why: say("engine.no-row", "type", e.Type), bug: true})
	}
	var first *Why
	for _, r := range from {
		var w *Why
		if r.Guard != nil {
			w = r.Guard(s.ctx(key, nil))
		}
		if w == nil {
			s.fire(r, key, nil)
			return
		}
		if first == nil {
			first = w
		}
	}
	panic(stop{why: first.Why, bug: !e.IsCommand() && !first.Late, code: first.Code, late: first.Late})
}

// authorize: the engine takes nothing at all while it runs as another user than the box's (invariant 11).
func authorize(m *Model, e *Event, now int64) *Refusal {
	if a := m.Install.Account; a != nil && a.UID != m.Self.UID && e.Type != "set-up-again" {
		return &Refusal{Why: say("engine.wrong-account", "name", a.Name), Code: "wrong-account"}
	}
	if e.IsCommand() {
		return may(m, e, now)
	}
	return nil
}

// may: who may send what, the one check (invariant 9). The owner is this machine. A trusted machine is a ready
// one, with its pinned key, signed within 5 min, and it acts only on its own.
func may(m *Model, e *Event, now int64) *Refusal {
	from := e.By.Machine
	sender := nameOf(m, from)
	refuse := func(why, code string) *Refusal { return &Refusal{Why: why, Code: code} }
	sendr, known := SENDERS[e.Type]
	if !known {
		who := sender
		if from == m.Self.ID {
			who = say("words.this-mac")
		}
		return &Refusal{Why: say("engine.unknown-request", "sender", who, "type", e.Type, "me", m.Self.Name), Code: "unknown-request", Bug: true}
	}
	// An id is one sender's: a retry of the same submit is taken, anyone else's is refused, here too.
	var taken *Refusal
	if e.Type == "submit" && e.Item != nil {
		if held := m.Items.At(e.Item.ID); held != nil && (held.From != from || held.Github) {
			taken = refuse(say("item.id-taken", "id", held.ID), "")
		}
	}
	if from == m.Self.ID {
		return taken
	}
	if sendr == "owner" {
		return refuse(say("engine.here-only", "type", e.Type, "me", m.Self.Name), "here-only")
	}
	p := m.Machines.At(from)
	if p == nil || p.State != "ready" {
		return refuse(say("peer.not-paired", "me", m.Self.Name), "not-paired")
	}
	if e.By.Key != p.Key {
		return refuse(say("engine.untrusted-key", "mac", sender, "me", m.Self.Name), "untrusted-key")
	}
	if has(m.Facts.Failing, "clock") || abs(now-e.By.At) > SKEW_MS {
		return refuse(say("check.clock"), "clock")
	}
	switch e.Type {
	case "submit":
		return taken
	case "cancel", "end":
		if it := m.Items.At(e.ID); it != nil && it.From != from {
			return refuse(say("item.only-sender", "from", nameOf(m, it.From), "id", e.ID, "me", m.Self.Name, "type", e.Type), "")
		}
	case "close", "extend":
		if sv := m.Services.At(e.ID); sv != nil && sv.From != from {
			id := "service.only-starter-or"
			if sv.From == m.Self.ID {
				id = "service.only-starter"
			}
			return refuse(say(id, "id", e.ID, "from", nameOf(m, sv.From), "me", m.Self.Name, "type", e.Type), "")
		}
	case "unpair":
		if e.Peer != from {
			return refuse(say("pair.only-ends", "me", m.Self.Name, "mac", nameOf(m, e.Peer)), "")
		}
	case "hand-over":
		if e.Peer != from {
			return refuse(say("pair.handover-not-own", "mac", sender, "peer", nameOf(m, e.Peer)), "")
		}
	}
	return nil
}

// notNow is why a person's request doesn't apply now, in their words.
func notNow(m *Model, e *Event, dim, key, cur string) string {
	if e.Type == "pause" || (e.Type == "pause-now" && cur == "paused") {
		return say("engine.already-paused", "by", nameOf(m, m.Admission.By))
	}
	if e.Type == "resume" {
		return say("engine.not-paused")
	}
	is := func(state, reason string) string {
		if reason != "" {
			return say("engine.is-why", "id", key, "state", state, "reason", reason)
		}
		return say("engine.is", "id", key, "state", state)
	}
	switch dim {
	case "item":
		if it := m.Items.At(key); it != nil {
			return is(it.State, it.Reason)
		}
		return say("engine.no-item", "id", key, "me", m.Self.Name)
	case "service":
		if sv := m.Services.At(key); sv != nil {
			return is(sv.State, sv.Reason)
		}
		return say("engine.no-service", "id", key, "me", m.Self.Name)
	case "machine":
		return say("engine.cant-while-pairing", "type", e.Type, "mac", nameOf(m, key), "state", strings.Replace(cur, ":", ", ", 1))
	}
	return say("engine.cant-while", "type", e.Type, "state", strings.Replace(cur, ":", ", ", 1))
}

// fromOf is where the event met the model: the state of the one thing it names, as "item j1 running".
func fromOf(m *Model, e *Event) string {
	for i := range ROWS {
		if has(ROWS[i].On, e.Type) {
			dim := ROWS[i].Dim
			key, ok := keyOf(dim, e)
			if !ok {
				return ""
			}
			if key != "" {
				return dim + " " + key + " " + stateOf(m, dim, key)
			}
			return dim + " " + stateOf(m, dim, key)
		}
	}
	return ""
}

func refuse(m *Model, r Refusal, e *Event) Result {
	r.From = fromOf(m, e)
	do := "log"
	if r.Bug {
		do = "log-bug"
	}
	return Result{Model: m, Effects: []Effect{{Do: do, Text: say("engine.refused", "why", r.Why)}}, Fired: []string{}, Refused: &r}
}
