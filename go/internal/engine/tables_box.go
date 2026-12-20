package engine

import (
	"math"
	"slices"
)

// --- Machines (the "paired" provider: added with the code on both screens) ---------------------------------

// pairable: a machine is its key, so the id it is asked under must be the hash of the key the code covers.
func pairable(c *Ctx) *Why {
	switch {
	case c.key == c.m.Self.ID:
		return no(say("pair.self"))
	case c.key != MachineID(c.e.Key):
		return no(say("pair.not-its-key", "peer", c.e.Name))
	case !takesWork(c.m):
		return no(say("pair.set-up-first"))
	}
	return nil
}

// startPairing keeps the keys the code was computed over with it: confirming pins those, never a key named later.
func startPairing(c *Ctx, asked bool) {
	was := c.m.Machines.At(c.key)
	p := &Machine{ID: c.key, Name: jsSlice(c.e.Name, 64), Via: "paired", State: "released", WatchingSince: c.now, Code: c.e.Code, CodeSince: ptr(c.now), AskedKey: c.e.Key, AskedPerson: c.e.Person, Asked: asked}
	if was != nil {
		p.State, p.WatchingSince = was.State, was.WatchingSince
	}
	c.m.Machines.Set(c.key, p)
	c.push(Effect{Do: "show-code", Peer: c.key, Code: c.e.Code, Asked: asked})
}

// TOLD_KEPT: how many of what this machine sent there whose end it told its person are kept.
const TOLD_KEPT = 1000

func lastN(xs []string, n int) []string {
	if len(xs) > n {
		return xs[len(xs)-n:]
	}
	return xs
}

// told says once each job this machine sent that a ready machine's read shows ended. Those ended before the first
// read since pairing are taken as told: old news.
func told(c *Ctx, p *Machine) {
	me := c.m.Self.ID
	var ended []StatusItem
	if p.Read != nil {
		for _, i := range p.Read.Status.Items {
			if i.From == me && IsFinal(i.State) {
				ended = append(ended, i)
			}
		}
	}
	if p.Told == nil {
		ids := make([]string, 0, len(ended))
		for _, i := range ended {
			ids = append(ids, i.ID)
		}
		p.Told = slices.Clone(lastN(ids, TOLD_KEPT))
		return
	}
	var fresh []string
	for _, i := range ended {
		if slices.Contains(p.Told, i.ID) {
			continue
		}
		fresh = append(fresh, i.ID)
		if i.Reason != "" {
			c.push(Effect{Do: "notify", Text: say("item.ended-there", "mac", p.Name, "id", i.ID, "state", i.State, "reason", ReasonText(i.Reason, p.Name, p.Name))})
		} else {
			c.push(Effect{Do: "notify", Text: say("item.ended-there-plain", "mac", p.Name, "id", i.ID, "state", i.State, "reason", "")})
		}
	}
	if len(fresh) > 0 {
		p.Told = slices.Clone(lastN(append(slices.Clone(p.Told), fresh...), TOLD_KEPT))
	}
}

// judgeCut: whether this Mac is cut off from the tailnet now. Back again, the time it was cut off is kept like a
// sleep: no paired Mac is counted lost for that silence.
func judgeCut(c *Ctx) {
	f := c.m.Facts
	if why := cutOff(c.m, c.now); why != "" {
		if f.Cut == nil || f.Cut.Why != why {
			since := c.now
			if f.Cut != nil {
				since = f.Cut.Since
			}
			f.Cut = &Cut{since, why}
			c.m.Facts = f
		}
	} else if f.Cut != nil {
		cut := f.Cut
		f.Cut = nil
		f.CutOff = sleepsKept(append(slices.Clone(f.CutOff), Sleep{c.now, c.now - cut.Since}), c.now)
		c.m.Facts = f
	}
}

// released: what pairing pinned goes, and the record stays to show it was there.
func released(c *Ctx) {
	p := c.m.Machines.At(c.key)
	c.m.Machines.Set(c.key, &Machine{ID: p.ID, Name: p.Name, Via: p.Via, State: "released", WatchingSince: p.WatchingSince})
}

func forgot(c *Ctx) {
	released(c)
	c.push(Effect{Do: "log", Text: say("pair.forgot", "peer", nameOf(c.m, c.key))})
}

func machineRows() []Row {
	codeAge := func(c *Ctx) int64 { return c.now - deref(c.m.Machines.At(c.key).CodeSince) }
	return []Row{
		{ID: "P1", Dim: "machine", On: []string{"pair"}, From: []string{"none", "released"}, To: "requested", Guard: pairable, Run: func(c *Ctx) { startPairing(c, false) }},
		{ID: "P1", Dim: "machine", On: []string{"pair-asked"}, From: []string{"none", "released"}, To: "requested", Guard: pairable, Run: func(c *Ctx) { startPairing(c, true) }},
		{
			ID: "P2", Dim: "machine", On: []string{"confirm-code"}, From: []string{"requested"}, To: "ready",
			Guard: func(c *Ctx) *Why {
				p := c.m.Machines.At(c.key)
				switch {
				case !c.e.By.Person:
					return no(say("pair.approve-person"))
				case codeAge(c) > CODE_MS:
					return no(say("pair.code-expired"))
				case p.AskedKey == "":
					return no(say("pair.no-key"))
				case c.e.Code != p.Code:
					// The code the person compared and said yes to must be this pairing's.
					return no(say("pair.wrong-code"))
				}
				return nil
			},
			Run: func(c *Ctx) {
				p := c.m.Machines.At(c.key)
				q := *p
				q.Code, q.CodeSince, q.AskedKey, q.AskedPerson, q.Asked, q.Handover = "", nil, "", "", false, ""
				q.Key = p.AskedKey
				if p.AskedPerson != "" {
					q.PersonKey, q.Owner = p.AskedPerson, PersonID(p.AskedPerson)
				}
				q.WatchingSince = c.now
				c.m.Machines.Set(c.key, &q)
				c.push(Effect{Do: "log", Text: say("pair.trusts", "peer", p.Name)})
			},
		},
		{
			ID: "P3", Dim: "machine", On: []string{"confirm-code"}, From: []string{"requested"}, To: "released",
			Guard: func(c *Ctx) *Why {
				if c.e.Code != c.m.Machines.At(c.key).Code {
					return nil
				}
				return no("match")
			},
			Run: released,
		},
		{ID: "P3", Dim: "machine", On: []string{"cancel-pairing"}, From: []string{"requested"}, To: "released", Run: released},
		{
			ID: "P3", Dim: "machine", On: []string{"tick"}, From: []string{"requested"}, To: "released",
			Guard: func(c *Ctx) *Why {
				if codeAge(c) > CODE_MS {
					return nil
				}
				return no("code-current")
			},
			Run: released,
		},
		// A pairing's nonce is held in memory only, so a restart ends it: the person pairs again.
		{
			ID: "P3", Dim: "machine", On: []string{"agent-started"}, From: []string{"requested"}, To: "released",
			Run: func(c *Ctx) {
				released(c)
				c.push(Effect{Do: "notify", Text: say("pair.restarted", "peer", nameOf(c.m, c.key))})
			},
		},
		// Unpaired here, or by that machine itself, or it said it was removed.
		{ID: "P4", Dim: "machine", On: []string{"unpair"}, From: []string{"ready"}, To: "released", Run: forgot},
		{ID: "P4", Dim: "machine", On: []string{"peer-removed"}, From: []string{"ready"}, To: "released", Run: forgot},
		{
			ID: "P.read", Dim: "machine", On: []string{"peer-answered"}, From: []string{"ready"}, To: "ready",
			Run: func(c *Ctx) {
				p := c.m.Machines.At(c.key)
				// Its name stays the one pinned at pairing: what it calls itself now is only shown beside it.
				p.Read = &Read{At: c.now, Protocol: c.e.Protocol, Status: deref(c.e.Status)}
				told(c, p)
				judgeCut(c)
			},
		},
		// It sent this machine a signed message: alive, whatever the last read of it said.
		{
			ID: "P.heard", Dim: "machine", On: []string{"peer-heard"}, From: []string{"ready"}, To: "ready",
			Run: func(c *Ctx) {
				if r := c.m.Machines.At(c.key).Read; r != nil {
					r.Heard = ptr(c.now)
				}
			},
		},
		// Its tell: what this machine sent there ended. Said at once, and only once.
		{
			ID: "P.told", Dim: "machine", On: []string{"peer-told"}, From: []string{"ready"}, To: "ready",
			Run: func(c *Ctx) {
				p := c.m.Machines.At(c.key)
				if slices.Contains(p.Told, c.e.ID) {
					return
				}
				c.push(Effect{Do: "notify", Text: say("item.told-there", "mac", p.Name, "id", c.e.ID, "text", c.e.Text)})
				p.Told = slices.Clone(lastN(append(slices.Clone(p.Told), c.e.ID), TOLD_KEPT))
			},
		},
		{
			// A machine's person key moves only by its own handover, with its person's yes. Its owner stays.
			ID: "P8", Dim: "machine", On: []string{"hand-over"}, From: []string{"ready"}, To: "ready",
			Guard: func(c *Ctx) *Why {
				p := c.m.Machines.At(c.key)
				if !c.e.By.Person {
					return no(say("pair.handover-unsigned", "mac", p.Name))
				}
				if p.PersonKey == c.e.Old || p.PersonKey == c.e.New {
					return nil
				}
				return no(say("pair.handover-other-key", "mac", p.Name, "me", c.m.Self.Name))
			},
			Run: func(c *Ctx) { c.m.Machines.At(c.key).PersonKey = c.e.New },
		},
		// This machine's side: which machines still pin its old person key, until each takes the handover.
		{
			ID: "P9", Dim: "machine", On: []string{"handover-due"}, From: []string{"ready"}, To: "ready",
			Run: func(c *Ctx) {
				h := "due"
				if c.e.Lost {
					h = "lost"
				}
				c.m.Machines.At(c.key).Handover = h
			},
		},
		{ID: "P9", Dim: "machine", On: []string{"handover-taken"}, From: []string{"ready"}, To: "ready", Run: func(c *Ctx) { c.m.Machines.At(c.key).Handover = "" }},
	}
}

// --- The box's settings and observed facts ---------------------------------------------------------------

// prunable is what B.prune drops: every finished item and service older than KEPT_MS, and the oldest finished
// items past the newest KEPT_MAX.
func prunable(m *Model, now int64) (items, services []string) {
	var done, young []*Item
	for i := range m.Items.Values() {
		if IsFinal(i.State) {
			done = append(done, i)
			if now-i.Since > KEPT_MS {
				items = append(items, i.ID)
			} else {
				young = append(young, i)
			}
		}
	}
	if over := len(done) - len(items) - KEPT_MAX; over > 0 {
		slices.SortStableFunc(young, oldestFirst)
		for _, i := range young[:over] {
			items = append(items, i.ID)
		}
	}
	for s := range m.Services.Values() {
		if !IsOpenService(s.State) && now-s.Since > KEPT_MS {
			services = append(services, s.ID)
		}
	}
	return items, services
}

func oldestFirst(a, b *Item) int {
	switch {
	case a.Since != b.Since:
		return sign(float64(a.Since - b.Since))
	case a.ID < b.ID:
		return -1
	case a.ID > b.ID:
		return 1
	}
	return 0
}

// CAP_MAX is the most of one kind of work a Mac runs at once, whatever its cap says.
const CAP_MAX = 64

// SLEEPS_MAX bounds the sleeps kept.
const SLEEPS_MAX = 256

// sleepsKept is this Mac's sleeps that can still matter: a sleep with LOST_MS of awake time after it goes.
func sleepsKept(slept []Sleep, now int64) []Sleep {
	var after int64
	from := len(slept)
	for from > 0 && now-slept[from-1].At-after < LOST_MS {
		from--
		after += slept[from].Ms
	}
	return slices.Clone(slept[max(from, len(slept)-SLEEPS_MAX):])
}

func notSetUp(c *Ctx) *Why {
	if s := c.m.Install.State; s == "not-installed" || s == "removing" {
		return no(say("install.not-set-up"))
	}
	return nil
}

func boxRows() []Row {
	return []Row{
		{
			// Quit: what runs here ends now, open services close and warm VMs stop; nothing new starts while they do.
			ID: "B.quit", Dim: "box", On: []string{"quit"}, From: []string{"box"}, To: "box",
			Run: func(c *Ctx) {
				c.m.Facts.Quitting = true
				why := say("box.quit", "mac", c.m.Self.Name)
				for it := range c.m.Items.Values() {
					if it.State == "starting" {
						c.cascade("W9", it.ID, &Cascade{"cancelled", why})
					} else if it.State == "running" {
						c.cascade("W10", it.ID, &Cascade{"cancelled", why})
					}
				}
				closeServices(c, "closed", why, nil)
				stopWarm(c, why)
			},
		},
		{
			ID: "B.offers", Dim: "box", On: []string{"set-offers"}, From: []string{"box"}, To: "box",
			Guard: func(c *Ctx) *Why {
				if w := notSetUp(c); w != nil {
					return w
				}
				// A cap only bounds new starts: lowering it below what runs would leave the box over it.
				if caps := c.e.Caps; caps != nil {
					l := load(c.m)
					for _, k := range WORK_KINDS {
						v := caps.of(k)
						if v == nil || *v != math.Trunc(*v) || math.IsInf(*v, 0) || *v < 0 || *v > CAP_MAX || *v < float64(l.of(k)) {
							return no(say("box.bad-caps", "max", CAP_MAX))
						}
					}
				}
				// Lowering a safety setting takes the person here; raising one, nothing.
				if low := lowered(&c.m.Settings, c.e.Offers, c.e.Caps); len(low) > 0 && !c.e.By.Person {
					return &Why{Why: loweredText(c.m.Self.Name, low), Code: "needs-person"}
				}
				return nil
			},
			Run: func(c *Ctx) {
				c.m.Settings.Offers = *c.e.Offers
				if caps := c.e.Caps; caps != nil {
					c.m.Settings.Caps = Caps{int64(*caps.Macos), int64(*caps.Linux), int64(*caps.Host)}
				}
				// A token never stays on a box that now takes no secrets.
				if c.m.Settings.Offers.NoSecrets {
					closeServices(c, "closed", say("box.no-secrets-now"), func(sv *Service) bool { return sv.Token })
					for it := range c.m.Items.Values() {
						if it.Secrets && it.State == "waiting" {
							c.cascade("W7", it.ID, &Cascade{"cancelled", say("box.no-secrets-now")})
						}
					}
				}
			},
		},
		{
			// OTLP export: where this Mac sends its health and log. Turning it on or pointing it elsewhere takes the
			// person here; turning it off, no one.
			ID: "B.export", Dim: "box", On: []string{"set-export"}, From: []string{"box"}, To: "box",
			Guard: func(c *Ctx) *Why {
				if w := notSetUp(c); w != nil {
					return w
				}
				ep := c.e.Endpoint
				if ep == nil {
					return nil
				}
				if bad := exportProblem(*ep); bad != "" {
					return no(bad)
				}
				if x := c.m.Settings.Export; (x == nil || x.Endpoint != *ep) && !c.e.By.Person {
					return &Why{Why: say("export.needs-person", "url", *ep, "mac", c.m.Self.Name), Code: "needs-person"}
				}
				return nil
			},
			Run: func(c *Ctx) {
				if ep := c.e.Endpoint; ep == nil {
					c.m.Settings.Export = nil
				} else {
					c.m.Settings.Export = &Export{*ep}
				}
			},
		},
		{
			// The separate account whole-Mac work is for: chosen by the person here, never the account taskbox runs
			// as, and never changed under whole-Mac work that waits or runs.
			ID: "B.wholeMac", Dim: "box", On: []string{"set-whole-mac"}, From: []string{"box"}, To: "box",
			Guard: func(c *Ctx) *Why {
				if w := notSetUp(c); w != nil {
					return w
				}
				if !c.e.By.Person {
					return no(say("whole.person", "mac", c.m.Self.Name))
				}
				if a, own := c.e.Account, c.m.Install.Account; a != nil {
					if a.UID == c.m.Self.UID || (own != nil && (a.UID == own.UID || a.GUID == own.GUID)) {
						return no(say("whole.own-account", "name", a.Name))
					}
					if a.UID < 501 || !ACCOUNT_NAME.MatchString(a.Name) {
						return no(say("whole.unknown", "name", a.Name))
					}
				}
				for i := range c.m.Items.Values() {
					if i.WholeMac && !IsFinal(i.State) {
						return no(say("whole.in-use"))
					}
				}
				return nil
			},
			Run: func(c *Ctx) { c.m.Settings.WholeMac = clonePtr(c.e.Account) },
		},
		{
			// The Mac slept: its own heartbeat didn't stall, and a paired Mac's silence while it slept isn't held
			// against it.
			ID: "B.woke", Dim: "box", On: []string{"woke"}, From: []string{"box"}, To: "box", Guard: asleep,
			Run: func(c *Ctx) {
				ms := int64(c.e.Slept)
				f := c.m.Facts
				f.Slept = sleepsKept(append(slices.Clone(f.Slept), Sleep{c.now, ms}), c.now)
				if f.Beat != nil {
					f.Beat = &Beat{f.Beat.Until + ms}
				}
				c.m.Facts = f
			},
		},
		{
			ID: "B.facts", Dim: "box", On: []string{"facts"}, From: []string{"box"}, To: "box",
			Run: func(c *Ctx) {
				c.m.Facts = c.m.Facts.apply(c.e.Facts)
				judgeCut(c)
				sweep(c)
			},
		},
		{
			// Finished work is kept 30 days, and at most 5,000 finished jobs: older records go, with their folders.
			// The only way an item or service leaves the model (invariant 2).
			ID: "B.prune", Dim: "box", On: []string{"tick"}, From: []string{"box"}, To: "box",
			Idle: pruneDue,
			Guard: func(c *Ctx) *Why {
				if i, s := prunable(c.m, c.now); len(i) > 0 || len(s) > 0 {
					return nil
				}
				return no("nothing")
			},
			Run: func(c *Ctx) {
				items, services := prunable(c.m, c.now)
				for _, id := range items {
					if !c.m.Items.At(id).FilesGone {
						c.push(Effect{Do: "remove-folder", ID: id})
					}
				}
				for _, id := range services {
					c.push(Effect{Do: "remove-folder", ID: id})
				}
				c.m.Items.DeleteAll(items)
				c.m.Services.DeleteAll(services)
			},
		},
	}
}

// keyOf is which instance an event acts on, for each dimension; ok is false when it names none.
func keyOf(dim string, e *Event) (string, bool) {
	switch dim {
	case "service":
		if e.ID != "" {
			return e.ID, true
		}
		if e.Service != nil {
			return e.Service.ID, true
		}
		return "", false
	case "item":
		if e.Type != "warm-took-job" && e.ID != "" {
			return e.ID, true
		}
		if e.Item != nil {
			return e.Item.ID, true
		}
		return "", false
	case "warm":
		return e.VM, e.VM != ""
	case "machine":
		return e.Peer, e.Peer != ""
	case "setup":
		return e.Step, e.Step != ""
	case "need":
		if len(e.Type) > 8 && e.Type[:8] == "connect-" {
			return "github", true
		}
		return e.Need, e.Need != ""
	}
	return "", true
}
