package engine

import (
	"math"
	"strings"
)

// --- Items -----------------------------------------------------------------------------------------------

func accepts(m *Model, s *ItemSpec, from string) string {
	o := m.Settings.Offers
	switch {
	case !idRe.MatchString(s.ID):
		return say("item.bad-id")
	case reservedID.MatchString(s.ID):
		return say("item.reserved-id", "id", s.ID)
	case m.Services.Has(s.ID):
		return say("item.id-is-service", "id", s.ID)
	case !takesWork(m):
		return say("item.not-set-up")
	case !offered(o, s.Kind, s.Github):
		what := say("setting.vm")
		if s.Kind == "host" {
			what = say("setting.host")
		} else if s.Github {
			what = say("setting.github")
		}
		return say("item.not-offered", "what", what)
	case s.WholeMac && (s.Kind != "host" || s.Shape != "workspace"):
		return say("item.whole-mac-host-only")
	case s.WholeMac && m.Settings.WholeMac == nil:
		return say("whole.none", "mac", m.Self.Name)
	case math.IsInf(s.MemoryGB, 0) || math.IsNaN(s.MemoryGB) || s.MemoryGB < 0:
		return say("item.bad-memory")
	case s.Kind != "host" && s.MemoryGB < VM_MEMORY_MIN_GB:
		return say("bounds.vm-memory", "min", VM_MEMORY_MIN_GB)
	case s.Secrets && (o.NoSecrets || s.NoSecrets):
		return say("item.no-secrets")
	// A chosen id could say what the job is about, and every Mac sees it.
	case o.Private && !RANDOM_ID.MatchString(s.ID):
		return say("item.private-random-id", "mac", m.Self.Name)
	}
	if from != m.Self.ID {
		n := 0
		for i := range m.Items.Values() {
			if i.From == from && i.State == "waiting" {
				n++
			}
		}
		if n >= QUEUED_MAX {
			return say("bounds.queue-full", "peer", nameOf(m, from), "me", m.Self.Name, "max", QUEUED_MAX)
		}
	}
	return ""
}

func createItem(c *Ctx, s ItemSpec, from string) *Item {
	it := &Item{ItemSpec: s, State: "waiting", From: from, QueuedAt: c.now, Since: c.now}
	it.Rank = clonePtr(s.Rank)
	// A box that makes every job private makes this one so; a job the sender made private stays so either way.
	it.Private = s.Private || c.m.Settings.Offers.Private
	c.m.Items.Set(s.ID, it)
	return it
}

// offered: each kind of work starts only while its own offer is on.
func offered(o Offers, kind string, github bool) bool {
	if kind == "host" {
		return o.Host
	}
	if github {
		return o.Github
	}
	return o.Vm
}

// canStart is "" when this work could start now, else why not.
func canStart(m *Model, w Work, now int64) string {
	switch {
	case m.Install.State != "installed":
		return say("item.wait-not-installed")
	case m.Facts.Quitting:
		return QUITTING
	case m.Facts.Restarting:
		return say("item.wait-restart")
	case m.Admission.State == "paused":
		return say("item.wait-paused")
	case failingNow(m, now):
		return say("item.wait-failing")
	}
	if b := blockedBy(m, w); b != "" {
		return say("item.wait-blocked", "check", b)
	}
	if !offered(m.Settings.Offers, w.Kind, w.Github) {
		return say("item.wait-not-offered")
	}
	if need := unmet(m, w); need != "" {
		offer := "vm"
		if w.Github {
			offer = "github"
		}
		return say("item.wait-setup", "offer", OFFER_NAMES[offer], "need", needText(m, need))
	}
	return room(m, w, nil)
}

func toEnding(c *Ctx, to, reason string) {
	it := c.item()
	it.Doing = ""
	if to == "closed" {
		to = "cancelled"
	}
	it.Ending = &Ending{to, reason}
	it.Lease = ptr(c.now + ENDING_MS)
	c.push(Effect{Do: "clean-up", ID: it.ID})
}

func finish(c *Ctx, reason string) {
	it := c.item()
	it.NoRoom = nil
	// Its room is free again: work held for room is tried at once.
	for w := range c.m.Items.Values() {
		if w.State == "waiting" && w.NoRoom != nil {
			w.NoRoom.Until = c.now
		}
	}
	it.Reason = reason
	// A step still open as the job ends another way is shown as stopped there.
	if it.Progress != nil {
		for i := range it.Progress.Steps {
			if s := &it.Progress.Steps[i]; s.State == "doing" {
				s.State, s.End = "stopped", ptr(float64(c.now))
			}
		}
	}
	it.Ending = nil
	if it.From != c.m.Self.ID {
		c.push(Effect{Do: "tell", Machine: it.From, ID: it.ID, Text: reason})
	}
}

// noRoomYet: held after the executor found no room (W15), until its time is up or room frees.
func noRoomYet(it *Item, now int64) string {
	if it.NoRoom != nil && now < it.NoRoom.Until {
		return say("item.wait-no-room", "why", it.NoRoom.Why)
	}
	return ""
}

func endTo(to string) func(c *Ctx) *Why {
	return func(c *Ctx) *Why {
		if e := c.item().Ending; e != nil && e.To == to {
			return nil
		}
		return no("other-outcome")
	}
}

func pastLease(c *Ctx) *Why {
	if l := c.item().Lease; l != nil && c.now > *l {
		return nil
	}
	return no("lease-current")
}

func newestRunning(m *Model) *Item {
	var best *Item
	for i := range m.Items.Values() {
		if i.State == "running" && (best == nil || deref(i.StartedAt) > deref(best.StartedAt)) {
			best = i
		}
	}
	return best
}

func minDeadline(v int64, deadline *int64) int64 {
	if deadline != nil {
		return min(v, *deadline)
	}
	return v
}

func itemRows() []Row {
	allItem := ITEM
	cascadeTo := func(c *Ctx) { toEnding(c, c.data.To, c.data.Reason) }
	cancelledBy := func(c *Ctx) string { return say("item.cancelled", "who", c.whoName()) }
	rows := []Row{
		{
			ID: "W2", Dim: "item", On: []string{"submit"}, From: []string{"none"}, To: "waiting",
			Guard: func(c *Ctx) *Why { return no(accepts(c.m, c.e.Item, c.who())) },
			Run:   func(c *Ctx) { createItem(c, *c.e.Item, c.who()) },
		},
		// The same id again returns the same item: a lost reply is retried safely.
		{ID: "W2.x", Dim: "item", On: []string{"submit"}, From: allItem, To: KEEP},
		{ID: "W7", Dim: "item", On: []string{"cancel"}, From: []string{"waiting"}, To: "cancelled", Run: func(c *Ctx) { finish(c, cancelledBy(c)) }},
		{ID: "W7", Dim: "item", On: []string{"cascade"}, From: []string{"waiting"}, To: "cancelled", Run: func(c *Ctx) { finish(c, c.data.Reason) }},
		{
			ID: "W6", Dim: "item", On: []string{"tick"}, From: []string{"waiting"}, To: "starting",
			Guard: func(c *Ctx) *Why {
				if w := canStart(c.m, c.item().work(), c.now); w != "" {
					return no(w)
				}
				return no(noRoomYet(c.item(), c.now))
			},
			Run: func(c *Ctx) {
				it := c.item()
				it.StartedAt = ptr(c.now)
				it.Lease = ptr(c.now + START_MS)
				it.Reason = ""
				if it.Kind != "host" {
					it.VM = "tb-" + it.ID
				}
				c.push(Effect{Do: "start-item", ID: it.ID, VM: it.VM})
			},
		},
		{
			ID: "W15", Dim: "item", On: []string{"item-no-room"}, From: []string{"starting"}, To: "waiting",
			Run: func(c *Ctx) {
				it := c.item()
				// Held until room may have changed, so the executor's look and the engine's count can't flap it.
				why := say("item.outside-vm")
				if c.e.Why != nil {
					why = *c.e.Why
				}
				why = jsSlice(why, 200)
				var tries int64 = 1
				if it.NoRoom != nil {
					tries = it.NoRoom.Tries + 1
				}
				if it.NoRoom == nil || it.NoRoom.Why != why {
					c.push(Effect{Do: "log", Text: say("item.no-room-yet", "id", it.ID, "why", why)})
				}
				wait := int64(NO_ROOM_MAX_MS)
				if tries-1 < 4 {
					wait = min(int64(NO_ROOM_MS)<<(tries-1), NO_ROOM_MAX_MS)
				}
				it.NoRoom = &NoRoom{Why: why, Tries: tries, Until: c.now + wait}
				it.Reason = why
				it.Doing, it.Lease, it.VM, it.StartedAt = "", nil, "", nil
			},
		},
		{
			ID: "W8", Dim: "item", On: []string{"item-up"}, From: []string{"starting"}, To: "running",
			Run: func(c *Ctx) {
				it := c.item()
				it.Ran = true
				it.Doing, it.NoRoom = "", nil
				it.Lease = ptr(c.now + RUN_LEASE_MS)
				if it.Shape == "job" {
					it.Deadline = ptr(c.now + JOB_MAX_MS)
				}
				// The person here sees another Mac take this whole Mac, and how to end it.
				if it.WholeMac && it.From != c.m.Self.ID {
					c.push(Effect{Do: "notify", Text: say("item.whole-mac-started", "from", nameOf(c.m, it.From), "id", it.ID)})
				}
			},
		},
		// A private job's reason is the plain word: the executor's own words stay in its log.
		{
			ID: "W9", Dim: "item", On: []string{"item-start-failed"}, From: []string{"starting"}, To: "ending",
			Run: func(c *Ctx) {
				reason := c.e.Reason
				if !c.item().Private && c.e.Why != nil && *c.e.Why != "" {
					reason = *c.e.Why
				}
				toEnding(c, "failed", reason)
			},
		},
		{ID: "W9", Dim: "item", On: []string{"cancel"}, From: []string{"starting"}, To: "ending", Run: func(c *Ctx) { toEnding(c, "cancelled", cancelledBy(c)) }},
		{ID: "W9", Dim: "item", On: []string{"tick"}, From: []string{"starting"}, To: "ending", Guard: pastLease, Run: func(c *Ctx) { toEnding(c, "failed", "prestart") }},
		{ID: "W9", Dim: "item", On: []string{"cascade"}, From: []string{"starting"}, To: "ending", Run: cascadeTo},
		{ID: "W10", Dim: "item", On: []string{"item-finished"}, From: []string{"running"}, To: "ending", Run: func(c *Ctx) { toEnding(c, "done", c.e.Result) }},
		{ID: "W10", Dim: "item", On: []string{"end"}, From: []string{"running"}, To: "ending", Run: func(c *Ctx) { toEnding(c, "done", say("item.ended", "who", c.whoName())) }},
		{ID: "W10", Dim: "item", On: []string{"cancel"}, From: []string{"running"}, To: "ending", Run: func(c *Ctx) { toEnding(c, "cancelled", cancelledBy(c)) }},
		{ID: "W10", Dim: "item", On: []string{"item-over-limit"}, From: []string{"running"}, To: "ending", Run: func(c *Ctx) { toEnding(c, "failed", c.e.Reason) }},
		// Its VM, runner or process ended by itself: failed at once with the true reason, not at its lease.
		{ID: "W10", Dim: "item", On: []string{"item-lost"}, From: []string{"running"}, To: "ending", Run: func(c *Ctx) { toEnding(c, "failed", "lost: "+c.e.Reason) }},
		{ID: "W10", Dim: "item", On: []string{"tick"}, From: []string{"running"}, To: "ending", Guard: pastLease, Run: func(c *Ctx) { toEnding(c, "failed", "timed-out") }},
		{
			// One at a time: the next newest ends only once the last one's cleanup has freed what it could.
			ID: "W10", Dim: "item", On: []string{"tick"}, From: []string{"running"}, To: "ending",
			Guard: func(c *Ctx) *Why {
				if !has(c.m.Facts.Failing, "disk-hard") {
					return no("disk-fine")
				}
				if n := newestRunning(c.m); n == nil || n.ID != c.key {
					return no("disk-fine")
				}
				for i := range c.m.Items.Values() {
					if i.State == "ending" && i.Ending != nil && i.Ending.Reason == "disk" {
						return no("disk-fine")
					}
				}
				return nil
			},
			Run: func(c *Ctx) { toEnding(c, "failed", "disk") },
		},
		{ID: "W10", Dim: "item", On: []string{"cascade"}, From: []string{"running"}, To: "ending", Run: cascadeTo},
	}
	// Cleanup has its own deadline: after it the VM is force-stopped, and the sweep stops it if it survives.
	for n, id := range []string{"W11", "W12", "W13"} {
		to := FINAL[n]
		rows = append(rows,
			Row{ID: id, Dim: "item", On: []string{"cleaned-up"}, From: []string{"ending"}, To: to, Guard: endTo(to), Run: func(c *Ctx) { finish(c, c.item().Ending.Reason) }},
			Row{
				ID: id, Dim: "item", On: []string{"tick"}, From: []string{"ending"}, To: to,
				Guard: func(c *Ctx) *Why {
					if w := endTo(to)(c); w != nil {
						return w
					}
					return pastLease(c)
				},
				Run: func(c *Ctx) {
					if vm := c.item().VM; vm != "" {
						c.push(Effect{Do: "force-stop", VM: vm})
					}
					finish(c, c.item().Ending.Reason)
				},
			})
	}
	stillRunning := func(c *Ctx) *Why {
		if has(c.e.Alive, c.key) {
			return no("still-running")
		}
		return nil
	}
	for n, id := range []string{"W14a", "W14b", "W14c"} {
		from := []string{ACTIVE[n]}
		if n == 2 {
			// Its outcome was known before the restart: only its cleanup was cut short.
			rows = append(rows, Row{
				ID: id, Dim: "item", On: []string{"agent-started"}, From: from, ToFn: func(c *Ctx) string { return c.item().Ending.To }, Reaches: FINAL,
				Guard: stillRunning,
				Run:   func(c *Ctx) { finish(c, say("item.cleanup-interrupted", "reason", c.item().Ending.Reason)) },
			})
		} else {
			rows = append(rows, Row{ID: id, Dim: "item", On: []string{"agent-started"}, From: from, To: "failed", Guard: stillRunning, Run: func(c *Ctx) { finish(c, "interrupted") }})
		}
		rows = append(rows, Row{ID: id, Dim: "item", On: []string{"cascade"}, From: from, To: "failed", Run: func(c *Ctx) { finish(c, c.data.Reason) }})
	}
	return append(rows,
		Row{
			// Still running through the restart: its executor beats again within a minute.
			ID: "W14.x", Dim: "item", On: []string{"agent-started"}, From: []string{"starting", "running"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if has(c.e.Alive, c.key) && c.item().Lease != nil {
					return nil
				}
				return no("not-alive")
			},
			Run: func(c *Ctx) {
				it := c.item()
				it.Lease = ptr(minDeadline(max(*it.Lease, c.now+RUN_LEASE_MS), it.Deadline))
			},
		},
		Row{
			ID: "W16", Dim: "item", On: []string{"warm-took-job"}, From: []string{"none"}, To: "running",
			Guard: func(c *Ctx) *Why {
				e := c.e
				w := c.m.Warm.At(e.VM)
				switch {
				case w == nil:
					return no(say("item.not-warm", "vm", e.VM))
				case c.m.Install.State != "installed":
					return no(say("item.warm-not-taking"))
				case c.m.Admission.State == "paused":
					return no(say("item.wait-paused"))
				}
				// Told to stop already: the job GitHub handed it in the meantime isn't taken.
				unwanted := w.Ending
				if unwanted == "" {
					unwanted = warmUnwanted(c.m)
				}
				if unwanted != "" {
					return no(unwanted)
				}
				if c.m.Settings.Offers.NoSecrets && (e.RepoUsesSecrets || e.Item.Secrets) {
					return no(say("item.warm-no-secrets"))
				}
				if !idRe.MatchString(e.Item.ID) {
					return no(say("item.warm-bad-id"))
				}
				return nil
			},
			Run: func(c *Ctx) {
				w := c.m.Warm.At(c.e.VM)
				c.m.Warm.Delete(c.e.VM)
				// A GitHub job runs in the warm VM that took it: its kind and size are the VM's, never whole-Mac.
				spec := *c.e.Item
				spec.WholeMac, spec.Kind, spec.Github, spec.MemoryGB = false, w.Kind, true, w.MemoryGB
				it := createItem(c, spec, c.m.Self.ID)
				it.VM, it.Ran = c.e.VM, true
				it.StartedAt, it.Lease, it.Deadline = ptr(c.now), ptr(c.now+RUN_LEASE_MS), ptr(c.now+JOB_MAX_MS)
			},
		},
		Row{
			// GitHub gave a job to a runner this box no longer admits, or under an id already here: stop it.
			ID: "W16.x", Dim: "item", On: []string{"warm-took-job"}, From: append([]string{"none"}, allItem...), To: KEEP,
			Guard: func(c *Ctx) *Why {
				if c.m.Warm.Has(c.e.VM) {
					return nil
				}
				return no(say("item.not-a-warm-vm"))
			},
			Run: func(c *Ctx) {
				c.m.Warm.Delete(c.e.VM)
				c.push(Effect{Do: "stop-vm", VM: c.e.VM, Why: say("warm.not-admitting")})
			},
		},
		Row{
			ID: "W.beat", Dim: "item", On: []string{"item-beat"}, From: []string{"starting", "running"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if c.e.Until > c.now {
					return nil
				}
				return no(say("lease.beat-past"))
			},
			Run: func(c *Ctx) {
				it := c.item()
				// A job's beats renew it up to its ceiling, never past.
				it.Lease = ptr(minDeadline(max(deref(it.Lease), c.e.Until), it.Deadline))
				if d := c.e.Doing; d != nil && *d != "" && it.State == "starting" {
					it.Doing = *d
				} else if d != nil {
					it.Doing = ""
				}
			},
		},
		Row{
			// The Mac slept, and its VMs with it: no item times out for time the Mac slept.
			ID: "W.woke", Dim: "item", On: []string{"woke"}, From: []string{"starting", "running", "ending"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if w := asleep(c); w != nil {
					return w
				}
				if c.item().Lease == nil {
					return no("no-lease")
				}
				return nil
			},
			Run: func(c *Ctx) {
				it := c.item()
				it.Lease = ptr(*it.Lease + int64(c.e.Slept))
				if it.Deadline != nil {
					it.Deadline = ptr(*it.Deadline + int64(c.e.Slept))
				}
			},
		},
		Row{
			// The job's checklist: shown, never stored, and it moves nothing.
			ID: "W.progress", Dim: "item", On: []string{"item-progress"}, From: ACTIVE, To: KEEP,
			Guard: func(c *Ctx) *Why { return no(progressProblem(c.e.Progress)) },
			Run:   func(c *Ctx) { c.item().Progress = c.e.Progress.clone() },
		},
		Row{
			// A finished job's folder goes 7 days after it ended, a private job's after 24 h; its record stays.
			ID: "W.files", Dim: "item", On: []string{"tick"}, From: FINAL, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if it := c.item(); !it.FilesGone && c.now-it.Since > filesKeptMs(it) {
					return nil
				}
				return no("files-kept")
			},
			Idle: filesDue,
			Run: func(c *Ctx) {
				c.item().FilesGone = true
				c.push(Effect{Do: "remove-folder", ID: c.key})
			},
		},
	)
}

func filesKeptMs(it *Item) int64 {
	if it.Private {
		return PRIVATE_FILES_KEPT_MS
	}
	return FILES_KEPT_MS
}

// filesDue: up to when W.files has nothing to do.
func filesDue(m *Model) int64 {
	t := int64(math.MaxInt64)
	for it := range m.Items.Values() {
		if IsFinal(it.State) && !it.FilesGone {
			t = min(t, it.Since+filesKeptMs(it))
		}
	}
	return t
}

// pruneDue: up to when B.prune has nothing to do.
func pruneDue(m *Model) int64 {
	n, t := 0, int64(math.MaxInt64)
	for it := range m.Items.Values() {
		if IsFinal(it.State) {
			n++
			t = min(t, it.Since+KEPT_MS)
		}
	}
	// More finished than KEPT_MAX: the oldest past it go now, whatever their age.
	if n > KEPT_MAX {
		return math.MinInt64
	}
	for s := range m.Services.Values() {
		if !IsOpenService(s.State) {
			t = min(t, s.Since+KEPT_MS)
		}
	}
	return t
}

// ProgressProblem is why a checklist isn't one the engine takes, or "".
func ProgressProblem(p *JobProgress) string { return progressProblem(p) }

func progressProblem(p *JobProgress) string {
	if p == nil || p.Steps == nil || len(p.Steps) > STEPS_MAX {
		return say("progress.too-many", "max", STEPS_MAX)
	}
	finite := func(f float64) bool { return !math.IsInf(f, 0) && !math.IsNaN(f) }
	integer := func(f float64) bool { return finite(f) && f == math.Trunc(f) }
	for _, s := range p.Steps {
		if s.Name == "" || utf16Len(s.Name) > STEP_NAME_MAX || !has(JOB_STEP_STATES, s.State) || !finite(s.At) || (s.End != nil && !finite(*s.End)) {
			return say("progress.bad-step", "max", STEP_NAME_MAX)
		}
	}
	if p.More != nil && !(integer(*p.More) && *p.More > 0) {
		return say("progress.bad-more")
	}
	if p.Percent != nil && !(integer(*p.Percent) && *p.Percent >= 0 && *p.Percent <= 100) {
		return say("progress.bad-percent")
	}
	if p.Text != nil && utf16Len(*p.Text) > STEP_NAME_MAX {
		return say("progress.bad-text", "max", STEP_NAME_MAX)
	}
	return ""
}

// --- Services (a server in its own Linux VM, reached from outside for a set time) ------------------------

func serviceProblem(m *Model, s *ServiceSpec) string {
	finite := func(f float64) bool { return !math.IsInf(f, 0) && !math.IsNaN(f) }
	switch {
	case !idRe.MatchString(s.ID):
		return say("service.bad-id")
	case reservedID.MatchString(s.ID):
		return say("item.reserved-id", "id", s.ID)
	case m.Items.Has(s.ID):
		return say("service.id-is-item", "id", s.ID)
	case s.Port != math.Trunc(s.Port) || s.Port < 1 || s.Port > 65535:
		return say("service.bad-port")
	case !finite(s.MemoryGB) || s.MemoryGB <= 0:
		return say("service.bad-memory")
	case !finite(s.ForMs) || s.ForMs < SERVICE_MIN_MS || s.ForMs > SERVICE_MAX_MS:
		return say("service.bad-time")
	case !has(SERVICE_EXITS, s.Exit):
		return say("service.bad-exit", "exits", strings.Join(SERVICE_EXITS, ", "))
	case s.Exit == "cloudflare-named" && !(s.Domain != "" && hostname(s.Domain) && s.Token):
		return say("service.domain-needs")
	case s.Exit == "cloudflare-quick" && (s.Domain != "" || s.Token):
		return say("service.quick-no-domain")
	case s.Token && (m.Settings.Offers.NoSecrets || s.NoSecrets):
		return say("service.no-secrets")
	}
	return ""
}

func closeTo(c *Ctx, to, reason string) {
	sv := c.svc()
	sv.Doing, sv.Counted = "", nil
	sv.Ending = &Ending{to, reason}
	sv.Lease = ptr(c.now + SERVICE_CLOSING_MS)
	c.push(Effect{Do: "close-service", ID: sv.ID})
}

func closedAs(c *Ctx) {
	sv := c.svc()
	sv.Reason = sv.Ending.Reason
	sv.Ending = nil
	if sv.From != c.m.Self.ID {
		c.push(Effect{Do: "tell", Machine: sv.From, ID: sv.ID, Text: sv.Reason})
	}
}

// credit: the time it asked for is time live; what Starting takes is given back, never past 24 h from now.
func credit(c *Ctx) {
	sv := c.svc()
	from := sv.StartedAt
	if sv.Counted != nil {
		from = *sv.Counted
	}
	sv.Until = min(sv.Until+c.now-from, c.now+SERVICE_MAX_MS)
	sv.Counted = ptr(c.now)
}

func svcPastLease(c *Ctx) *Why {
	if l := c.svc().Lease; l != nil && c.now > *l {
		return nil
	}
	return no("lease-current")
}

func serviceRows() []Row {
	return []Row{
		{
			// No waiting: like ngrok, a service starts now or says why not.
			ID: "SV1", Dim: "service", On: []string{"serve"}, From: []string{"none"}, To: "starting",
			Guard: func(c *Ctx) *Why {
				s := c.e.Service
				if w := serviceProblem(c.m, s); w != "" {
					return no(w)
				}
				if w := canStart(c.m, Work{Kind: "linux", MemoryGB: s.MemoryGB}, c.now); w != "" {
					return no(say("service.cant-start", "me", c.m.Self.Name, "why", w))
				}
				return nil
			},
			Run: func(c *Ctx) {
				s := *c.e.Service
				sv := &Service{ServiceSpec: s, State: "starting", From: c.who(), Since: c.now, StartedAt: c.now, Until: c.now + int64(s.ForMs), VM: "tb-" + s.ID, Lease: ptr(c.now + SERVICE_START_MS)}
				c.m.Services.Set(s.ID, sv)
				c.push(Effect{Do: "start-service", ID: sv.ID, VM: sv.VM})
			},
		},
		{
			// Live only once a check from outside reached the server through its URL.
			ID: "SV2", Dim: "service", On: []string{"service-live"}, From: []string{"starting"}, To: "live",
			Guard: func(c *Ctx) *Why {
				if serviceURL.MatchString(c.e.URL) {
					return nil
				}
				return no(say("service.bad-url"))
			},
			Run: func(c *Ctx) {
				sv := c.svc()
				credit(c)
				sv.Counted = nil
				sv.URL, sv.Doing = c.e.URL, ""
				sv.CheckedAt, sv.Lease = ptr(c.now), ptr(c.now+SERVICE_CHECK_MS)
			},
		},
		{
			// Each later check: a pass renews the lease; a fail leaves it to run out; one that couldn't leave this
			// Mac isn't counted.
			ID: "SV3", Dim: "service", On: []string{"service-check"}, From: []string{"live", "closing"}, To: KEEP,
			Run: func(c *Ctx) {
				sv := c.svc()
				if sv.State != "live" {
					return
				}
				if c.e.OK {
					sv.CheckedAt = ptr(c.now)
				}
				if c.e.OK || c.e.Offline {
					sv.Lease = ptr(c.now + SERVICE_CHECK_MS)
				}
			},
		},
		{
			ID: "SV4", Dim: "service", On: []string{"extend"}, From: openSvcStates, To: KEEP,
			Guard: func(c *Ctx) *Why {
				ms := c.e.ForMs
				if ms == nil || math.IsInf(*ms, 0) || math.IsNaN(*ms) || *ms <= 0 {
					return no(say("service.extend-some"))
				}
				if float64(c.svc().Until)+*ms-float64(c.now) > SERVICE_MAX_MS {
					return no(say("service.extend-less"))
				}
				return nil
			},
			Run: func(c *Ctx) { c.svc().Until += int64(*c.e.ForMs) },
		},
		{ID: "SV5", Dim: "service", On: []string{"close"}, From: openSvcStates, To: "closing", Run: func(c *Ctx) { closeTo(c, "closed", say("service.closed-by", "who", c.whoName())) }},
		{
			ID: "SV.wait", Dim: "service", On: []string{"tick"}, From: []string{"starting"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				sv := c.svc()
				from := sv.StartedAt
				if sv.Counted != nil {
					from = *sv.Counted
				}
				if c.now > from {
					return nil
				}
				return no("counted-to-now")
			},
			Run: credit,
		},
		{
			ID: "SV6", Dim: "service", On: []string{"tick"}, From: openSvcStates, To: "closing",
			Guard: func(c *Ctx) *Why {
				if c.now >= c.svc().Until {
					return nil
				}
				return no("time-left")
			},
			Run: func(c *Ctx) { closeTo(c, "closed", say("service.time-out")) },
		},
		{ID: "SV7", Dim: "service", On: []string{"tick"}, From: []string{"starting"}, To: "closing", Guard: svcPastLease, Run: func(c *Ctx) { closeTo(c, "failed", say("service.never-live")) }},
		{ID: "SV8", Dim: "service", On: []string{"tick"}, From: []string{"live"}, To: "closing", Guard: svcPastLease, Run: func(c *Ctx) { closeTo(c, "failed", say("service.stopped-answering")) }},
		{
			ID: "SV.beat", Dim: "service", On: []string{"service-beat"}, From: []string{"starting"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if c.e.Until > c.now {
					return nil
				}
				return no(say("lease.beat-past"))
			},
			Run: func(c *Ctx) {
				sv := c.svc()
				sv.Lease = ptr(c.e.Until)
				if d := c.e.Doing; d != nil {
					sv.Doing = *d
				}
			},
		},
		{
			// The Mac slept: its outside checks and deadlines move on by the sleep. Its lifetime doesn't.
			ID: "SV.woke", Dim: "service", On: []string{"woke"}, From: []string{"starting", "live", "closing"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if w := asleep(c); w != nil {
					return w
				}
				if c.svc().Lease == nil {
					return no("no-lease")
				}
				return nil
			},
			Run: func(c *Ctx) { c.svc().Lease = ptr(*c.svc().Lease + int64(c.e.Slept)) },
		},
		{ID: "SV9", Dim: "service", On: []string{"service-start-failed"}, From: []string{"starting"}, To: "closing", Run: func(c *Ctx) { closeTo(c, "failed", c.e.Reason) }},
		{ID: "SV10", Dim: "service", On: []string{"service-lost"}, From: openSvcStates, To: "closing", Run: func(c *Ctx) { closeTo(c, "failed", "lost: "+c.e.Reason) }},
		{ID: "SV11", Dim: "service", On: []string{"service-closed"}, From: []string{"closing"}, ToFn: func(c *Ctx) string { return c.svc().Ending.To }, Reaches: []string{"closed", "failed"}, Run: closedAs},
		{
			// Cleanup has its own deadline: then the VM is force-stopped, and the sweep stops it if it survives.
			ID: "SV12", Dim: "service", On: []string{"tick"}, From: []string{"closing"}, ToFn: func(c *Ctx) string { return c.svc().Ending.To }, Reaches: []string{"closed", "failed"}, Guard: svcPastLease,
			Run: func(c *Ctx) {
				c.push(Effect{Do: "force-stop", VM: c.svc().VM})
				closedAs(c)
			},
		},
		{
			ID: "SV13", Dim: "service", On: []string{"cascade"}, From: openSvcStates, To: "closing",
			Run: func(c *Ctx) {
				to := "failed"
				if c.data.To == "closed" {
					to = "closed"
				}
				closeTo(c, to, c.data.Reason)
			},
		},
		{
			// Its Mac's taskbox was put in the Trash or its account removed: it fails at once.
			ID: "SV15", Dim: "service", On: []string{"cascade"}, From: []string{"starting", "live", "closing"}, To: "failed",
			Run: func(c *Ctx) {
				c.svc().Ending = &Ending{"failed", c.data.Reason}
				closedAs(c)
			},
		},
		{
			// At agent start: a service whose VM is gone was interrupted.
			ID: "SV14", Dim: "service", On: []string{"agent-started"}, From: []string{"starting", "live", "closing"},
			ToFn: func(c *Ctx) string {
				if e := c.svc().Ending; e != nil {
					return e.To
				}
				return "failed"
			}, Reaches: []string{"closed", "failed"},
			Guard: func(c *Ctx) *Why {
				if has(c.e.Alive, c.key) {
					return no("still-running")
				}
				return nil
			},
			Run: func(c *Ctx) {
				sv := c.svc()
				reason := "interrupted"
				if sv.Ending != nil {
					reason = sv.Ending.Reason
				}
				sv.Ending = &Ending{"failed", reason}
				closedAs(c)
			},
		},
	}
}

// --- Warm VMs (they hold capacity; GitHub turns one into an item, W16) ------------------------------------

// warmUnwanted is why no warm VM should be there now, or "".
func warmUnwanted(m *Model) string {
	switch {
	case m.Facts.Quitting:
		return QUITTING
	case !m.Settings.Offers.Github:
		return say("github.not-offered")
	case m.Settings.Needs.Github.State != "done":
		return say("item.wait-setup", "offer", OFFER_NAMES["github"], "need", needText(m, "github"))
	case has(m.Facts.Failing, "github"):
		return say("github.stopped")
	}
	// Whole-Mac work runs alone, and a warm VM is only ever standing by: it gives the Mac up.
	for i := range m.Items.Values() {
		if i.WholeMac && (i.State == "waiting" || IsActive(i.State)) {
			return say("github.whole-mac")
		}
	}
	return ""
}

// stopWarm asks each warm VM not stopping yet to stop, once.
func stopWarm(c *Ctx, why string) {
	for w := range c.m.Warm.Values() {
		if w.Ending == "" {
			w.Ending = why
			c.push(Effect{Do: "stop-vm", VM: w.VM, Why: why})
		}
	}
}

func warmRows() []Row {
	return []Row{
		{
			ID: "WV1", Dim: "warm", On: []string{"warm-wanted"}, From: []string{"none"}, To: "warm",
			Guard: func(c *Ctx) *Why {
				if !idRe.MatchString(c.e.VM) {
					return no(say("warm.bad-name"))
				}
				if w := warmUnwanted(c.m); w != "" {
					return no(w)
				}
				return no(canStart(c.m, Work{Kind: c.e.Kind, MemoryGB: c.e.MemoryGB, Github: true}, c.now))
			},
			Run: func(c *Ctx) {
				c.m.Warm.Set(c.e.VM, &Warm{VM: c.e.VM, Kind: c.e.Kind, MemoryGB: c.e.MemoryGB, Since: c.now})
				c.push(Effect{Do: "start-warm", VM: c.e.VM, Kind: c.e.Kind})
			},
		},
		{ID: "WV2", Dim: "warm", On: []string{"warm-gone", "cascade"}, From: []string{"warm"}, To: "none"},
		{
			// GitHub turned off, no longer connected or not answering, or whole-Mac work waiting: warm VMs stop.
			ID: "WV3", Dim: "warm", On: []string{"tick"}, From: []string{"warm"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if c.m.Warm.At(c.key).Ending != "" {
					return no("stopping")
				}
				if warmUnwanted(c.m) != "" {
					return nil
				}
				return no("wanted")
			},
			Run: func(c *Ctx) {
				w := c.m.Warm.At(c.key)
				w.Ending = warmUnwanted(c.m)
				c.push(Effect{Do: "stop-vm", VM: w.VM, Why: w.Ending})
			},
		},
	}
}
