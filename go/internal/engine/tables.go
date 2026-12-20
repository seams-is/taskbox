package engine

import (
	"math"
	"regexp"
	"slices"
	"strings"
)

// The declared transitions of the stored dimensions, as one plain table (src/engine/tables.ts). Each row has its
// spec id, its triggers (an event, a turn of the clock, or a cascade from another row), the states it leaves, the
// state it reaches, a guard that may refuse with a reason, and a run that writes the row's data and its effects.
// Rows that keep the state (To KEEP) change data only.

// KEEP: a row whose To is KEEP leaves the state as it is.
const KEEP = "="

// Cascade is what a row firing another row tells it: where the item or service ends up, and why.
type Cascade struct {
	To     string
	Reason string
}

// Why is a guard's refusal: its words, a code when a caller acts on it (CODES), and late for a fact that came
// after what it reports on had moved on. A nil Why passes.
type Why struct {
	Why  string
	Code string
	Late bool
}

// no is a refusal in words, or nil for "": a guard's empty words pass, as an empty string is false in TypeScript.
func no(s string) *Why {
	if s == "" {
		return nil
	}
	return &Why{Why: s}
}

// Ctx is what a guard and a run see: the draft model, the event, the time, the instance, a cascade's data, and
// the stepper that fires other rows and collects effects.
type Ctx struct {
	m    *Model
	e    *Event
	now  int64
	key  string
	data *Cascade
	s    *stepper
}

func (c *Ctx) push(fx ...Effect)                     { c.s.out = append(c.s.out, fx...) }
func (c *Ctx) cascade(id, key string, data *Cascade) { c.s.cascade(id, key, data) }

type Row struct {
	ID      string
	Dim     string
	On      []string
	From    []string
	To      string              // a state, or KEEP; "" when ToFn works it out
	ToFn    func(c *Ctx) string // the state, worked out as the row fires
	Reaches []string            // every state ToFn may give
	Guard   func(c *Ctx) *Why
	Run     func(c *Ctx)
	// Idle: a row on time alone, which up to this time fires on no instance of the model a step was given.
	Idle func(m *Model) int64
}

// ROWS is every declared row, in the order they are tried.
var ROWS []Row

func init() {
	ROWS = slices.Concat(installRows(), setupRows(), admissionRows(), itemRows(), serviceRows(), warmRows(), machineRows(), boxRows())
	tableProblems = CheckTables()
}

var (
	idRe          = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)
	reservedID    = regexp.MustCompile(`(?i)^(gh|warm)-`)
	ACCOUNT_NAME  = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$`)
	RANDOM_ID     = regexp.MustCompile(`^task_[0-9a-f]{32}$`)
	githubOrg     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}$`)
	hostnameRe    = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
	serviceURL    = regexp.MustCompile(`^https://[^\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}/]+/?$`)
	QUITTING      = say("box.quitting")
	allInstall    = INSTALL
	judgedNeeds   = slices.DeleteFunc(slices.Clone(NEED_STATES), func(s string) bool { return has(CONNECTING, s) })
	openSvcStates = []string{"starting", "live"}
)

func hostname(s string) bool { return len(s) >= 1 && len(s) <= 253 && hostnameRe.MatchString(s) }

// who sent the event (this machine for a fact), by id, and by name for the words a person reads.
func (c *Ctx) who() string {
	if c.e.IsCommand() {
		return c.e.By.Machine
	}
	return c.m.Self.ID
}

func (c *Ctx) whoName() string { return nameOf(c.m, c.who()) }
func (c *Ctx) item() *Item     { return c.m.Items.At(c.key) }
func (c *Ctx) svc() *Service   { return c.m.Services.At(c.key) }
func (c *Ctx) gh() *NeedRec    { return &c.m.Settings.Needs.Github }

// nameOf is a machine's name for display: this one's, a paired one's, or its id.
func nameOf(m *Model, id string) string {
	if id == m.Self.ID {
		return m.Self.Name
	}
	if p := m.Machines.At(id); p != nil {
		return p.Name
	}
	return id
}

func takesWork(m *Model) bool { return m.Install.State == "installed" }

func busyWith(m *Model) int {
	n := 0
	for i := range m.Items.Values() {
		if has(ACTIVE, i.State) {
			n++
		}
	}
	for s := range m.Services.Values() {
		if IsOpenService(s.State) {
			n++
		}
	}
	return n
}

// Idle is whether no item and no service runs: what a restart onto a new version of the app waits for.
func Idle(m *Model) bool { return busyWith(m) == 0 }

func stateOf(m *Model, dim, key string) string {
	switch dim {
	case "install":
		return m.Install.State
	case "setup":
		if s := m.Install.Setup.Step(key); s != nil {
			return s.State
		}
	case "need":
		if n := m.Settings.Needs.Of(key); n != nil {
			return n.State
		}
	case "admission":
		return m.Admission.State
	case "item":
		if i := m.Items.At(key); i != nil {
			return i.State
		}
	case "service":
		if s := m.Services.At(key); s != nil {
			return s.State
		}
	case "warm":
		if m.Warm.Has(key) {
			return "warm"
		}
	case "machine":
		if p := m.Machines.At(key); p != nil {
			return p.State
		}
	case "box":
		return "box"
	}
	return "none"
}

func setState(m *Model, dim, key, to string, now int64) {
	switch dim {
	case "install":
		m.Install.State = to
	case "setup":
		m.Install.Setup.Step(key).State = to
	case "need":
		m.Settings.Needs.Of(key).State = to
	case "admission":
		m.Admission.State = to
	case "item":
		it := m.Items.At(key)
		if it == nil {
			return
		}
		if it.State != to {
			it.Since = now
		}
		it.State = to
		if IsFinal(to) {
			it.Lease = nil
		}
	case "service":
		sv := m.Services.At(key)
		if sv == nil {
			return
		}
		if sv.State != to {
			sv.Since = now
		}
		sv.State = to
		if !IsOpenService(to) {
			sv.Lease = nil
		}
	case "warm":
		if to == "none" {
			m.Warm.Delete(key)
		}
	case "machine":
		if p := m.Machines.At(key); p != nil {
			p.State = to
		}
	}
}

func freshSetup() Setup {
	var s Setup
	for i := range s {
		s[i] = StepRec{State: "pending"}
	}
	return s
}

func freshNeeds() Needs {
	return Needs{Tools: NeedRec{State: "pending"}, Github: NeedRec{State: "pending"}}
}

// --- Install ---------------------------------------------------------------------------------------------

// endAll ends every item still open, through its own declared row, as removal or a lost account needs.
func endAll(c *Ctx, cause, reason string) {
	via := map[string]string{"waiting": "W7", "starting": "W9", "running": "W10"}
	if cause != "cancel" {
		via = map[string]string{"waiting": "W7", "starting": "W14a", "running": "W14b", "ending": "W14c"}
	}
	for it := range c.m.Items.Values() {
		if id, ok := via[it.State]; ok {
			to := "failed"
			if cause == "cancel" || it.State == "waiting" {
				to = "cancelled"
			}
			c.cascade(id, it.ID, &Cascade{to, reason})
		}
	}
	if cause == "cancel" {
		closeServices(c, "closed", reason, nil)
		return
	}
	// Interrupted: the shell ends what runs itself, so a service is over at once, not closing.
	for sv := range c.m.Services.Values() {
		if sv.State == "starting" || sv.State == "live" || sv.State == "closing" {
			c.cascade("SV15", sv.ID, &Cascade{"failed", reason})
		}
	}
}

// closeServices closes every service that is starting or live, through its own declared row (SV13).
func closeServices(c *Ctx, to, reason string, only func(*Service) bool) {
	for sv := range c.m.Services.Values() {
		if (sv.State == "starting" || sv.State == "live") && (only == nil || only(sv)) {
			c.cascade("SV13", sv.ID, &Cascade{to, reason})
		}
	}
}

func installRows() []Row {
	return []Row{
		{
			ID: "I1", Dim: "install", On: []string{"pkg-installed"}, From: []string{"not-installed"},
			ToFn: func(c *Ctx) string {
				if c.e.Kept && c.m.Install.Account != nil {
					return "installed"
				}
				return "setting-up"
			},
			Reaches: []string{"installed", "setting-up"},
			Guard: func(c *Ctx) *Why {
				if c.e.Macos < 26 {
					return no(say("install.macos-old"))
				}
				return nil
			},
			Run: func(c *Ctx) {
				c.m.Install.Version = c.e.Version
				if c.e.Kept && c.m.Install.Account != nil {
					return
				}
				c.m.Install.Setup = freshSetup()
				c.m.Settings.Needs = freshNeeds()
				c.m.Install.Setup.Step("installer").State = "done"
				c.push(Effect{Do: "open-setup"})
			},
		},
		{
			// Setup is done once the Mac's own steps are: what a service needs never holds it.
			ID: "I2", Dim: "install", On: []string{"tick"}, From: []string{"setting-up"}, To: "installed",
			Guard: func(c *Ctx) *Why {
				if c.m.Install.Account == nil {
					return no("no-account")
				}
				var open []string
				for i, s := range SETUP_STEPS {
					if st := c.m.Install.Setup[i].State; st != "done" && st != "skipped" {
						open = append(open, s)
					}
				}
				if len(open) > 0 {
					return no("steps-left: " + strings.Join(open, ", "))
				}
				return nil
			},
			Run: func(c *Ctx) {
				c.m.Admission = AdmissionRec{State: "open", Generation: c.m.Admission.Generation, Since: c.now, By: c.m.Self.ID}
				c.push(Effect{Do: "announce", What: "installed"})
			},
		},
		{
			ID: "I3", Dim: "install", On: []string{"cancel-setup"}, From: []string{"setting-up"}, To: "not-installed",
			Run: func(c *Ctx) {
				c.m.Install.Account = nil
				c.m.Settings.WholeMac = nil
				c.m.Install.Setup = freshSetup()
				c.m.Settings.Needs = freshNeeds()
				c.push(Effect{Do: "unregister-agent"}, Effect{Do: "delete-own-files"})
			},
		},
		{
			ID: "I8", Dim: "install", On: []string{"remove"}, From: []string{"installed"}, To: "removing",
			Guard: func(c *Ctx) *Why {
				if !c.e.By.Person {
					return no(say("install.remove-person"))
				}
				n := busyWith(c.m)
				if n > 0 && !c.e.Now {
					if n == 1 {
						return no(say("install.remove-running-one"))
					}
					return no(say("install.remove-running", "n", n))
				}
				return nil
			},
			Run: func(c *Ctx) {
				endAll(c, "cancel", say("install.removed-by", "who", c.whoName()))
				stopWarm(c, "removing")
				c.m.Install.Removal = &Removal{Everything: c.e.Everything}
				c.push(Effect{Do: "run-removal", Everything: c.e.Everything})
			},
		},
		{
			ID: "I9", Dim: "install", On: []string{"removal-done"}, From: []string{"removing"}, To: "not-installed",
			Guard: func(c *Ctx) *Why {
				if busyWith(c.m) > 0 {
					return no(say("install.still-cleaning"))
				}
				return nil
			},
			Run: func(c *Ctx) {
				c.m.Install.Account = nil
				c.m.Install.Removal = nil
				c.m.Settings.WholeMac = nil
				c.m.Install.Setup = freshSetup()
				c.m.Settings.Needs = freshNeeds()
				c.push(Effect{Do: "announce", What: "removed"}, Effect{Do: "unregister-agent"})
			},
		},
		{
			ID: "I9.step", Dim: "install", On: []string{"removal-step"}, From: []string{"removing"}, To: KEEP,
			Run: func(c *Ctx) {
				r := c.m.Install.Removal
				c.m.Install.Removal = &Removal{Everything: r != nil && r.Everything, Step: jsSlice(c.e.Text, 200)}
			},
		},
		{
			ID: "I11", Dim: "install", On: []string{"set-up-again"}, From: []string{"installed"}, To: "setting-up",
			Guard: func(c *Ctx) *Why {
				if !c.e.By.Person {
					return no(say("install.again-person"))
				}
				// Only the user now at the Mac, and only once the bound account is gone: never a takeover of a live box.
				a := c.m.Install.Account
				if c.e.Account == nil || c.e.Account.UID != c.m.Self.UID || (a != nil && c.m.Self.UID == a.UID) || !c.e.BoundAccountGone {
					name := "undefined"
					if a != nil {
						name = a.Name
					}
					return no(say("install.account-still-here", "name", name))
				}
				return nil
			},
			Run: func(c *Ctx) {
				endAll(c, "interrupt", say("install.account-removed"))
				stopWarm(c, say("install.account-removed"))
				c.m.Install.Account = nil
				c.m.Settings.WholeMac = nil
				c.m.Install.Setup = freshSetup()
				c.m.Settings.Needs = freshNeeds()
				c.m.Install.Setup.Step("installer").State = "done"
				c.push(Effect{Do: "open-setup"})
			},
		},
		{
			ID: "I.account", Dim: "install", On: []string{"account-read"}, From: []string{"setting-up", "installed"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				a, b := c.e.Account, c.m.Install.Account
				if c.m.Install.State == "setting-up" {
					if a.UID == c.m.Self.UID {
						return nil
					}
					return no(say("install.account-not-at-screen"))
				}
				if b != nil && b.UID == a.UID && b.GUID == a.GUID {
					return nil
				}
				return no(say("install.account-different"))
			},
			// Bound by UID and GeneratedUID, never by name: a rename only changes what peers are told.
			Run: func(c *Ctx) { c.m.Install.Account = clonePtr(c.e.Account) },
		},
		{
			// Recovery at every agent start: re-asks the shell for the idempotent step the stored state is part way
			// through, and sweeps. The version that starts is the one installed.
			ID: "REC", Dim: "install", On: []string{"agent-started"}, From: allInstall, To: KEEP,
			Run: func(c *Ctx) {
				if c.m.Install.State == "removing" {
					r := c.m.Install.Removal
					c.push(Effect{Do: "run-removal", Everything: r != nil && r.Everything})
				}
				c.m.Install.Version = c.e.Version
				for _, w := range slices.Clone(c.m.Warm.Keys()) {
					if !has(c.e.Alive, w) {
						c.cascade("WV2", w, nil)
					}
				}
				c.push(Effect{Do: "delete-stale-runners"})
				sweep(c)
			},
		},
	}
}

// sweep stops taskbox-named VMs that no open item, open service or warm VM owns. Never the person's own.
func sweep(c *Ctx) {
	owned := map[string]bool{}
	for i := range c.m.Items.Values() {
		if !IsFinal(i.State) && i.VM != "" {
			owned[i.VM] = true
		}
	}
	for s := range c.m.Services.Values() {
		if IsOpenService(s.State) {
			owned[s.VM] = true
		}
	}
	for _, w := range c.m.Warm.Keys() {
		owned[w] = true
	}
	for _, v := range c.m.Facts.VMs {
		if v.Taskbox && !owned[v.Name] {
			c.push(Effect{Do: "stop-vm", VM: v.Name, Why: say("vm.leak")})
		}
	}
}

// --- Connect GitHub --------------------------------------------------------------------------------------

func samePtr(a, b *int64) bool { return (a == nil && b == nil) || (a != nil && b != nil && *a == *b) }

func ours(c *Ctx) *Why {
	if samePtr(c.gh().Attempt, c.e.Attempt) {
		return nil
	}
	return &Why{Why: "earlier-connect", Late: true}
}

// ended: the connect ends, its lease and attempt with it; last: the connect that ended, whose own answer, come
// too late, still counts. A failure waits for the person.
func ended(c *Ctx, detail string, failed bool) {
	g := c.gh()
	if g.Attempt != nil {
		g.Last = g.Attempt
	}
	g.Attempt, g.Until = nil, nil
	g.ConnectFailed = failed
	g.Detail = &detail
}

func failedText(c *Ctx) string {
	org := c.gh().Org
	switch c.e.Reason {
	case "timeout":
		return say("connect.timeout", "org", org)
	case "unreachable":
		return say("connect.unreachable", "app", c.e.App, "why", deref(c.e.Why), "org", org)
	case "refused":
		return say("connect.refused", "app", c.e.App, "why", deref(c.e.Why), "org", org)
	case "wrong-account":
		return say("connect.wrong-account", "app", c.e.App, "owner", c.e.Owner, "org", org)
	}
	return "undefined"
}

func deref[T any](p *T) T {
	var z T
	if p == nil {
		return z
	}
	return *p
}

// asleep: a wake is some time asleep; each deadline that was running moves on by it.
func asleep(c *Ctx) *Why {
	if s := c.e.Slept; !math.IsInf(s, 0) && !math.IsNaN(s) && s > 0 {
		return nil
	}
	return no("no-sleep")
}

func notGithub(c *Ctx) *Why {
	if c.key == "github" {
		return nil
	}
	return no("not-github")
}

func connectRows() []Row {
	return []Row{
		{
			ID: "GH1", Dim: "need", On: []string{"connect-github"}, From: NEED_STATES, To: "waiting-for-browser",
			Guard: func(c *Ctx) *Why {
				org := c.e.Org
				switch {
				case c.key != "github":
					return no("not-github")
				case c.m.Install.Account == nil:
					return no(say("install.not-set-up"))
				case !c.m.Settings.Offers.Github:
					return no(say("connect.not-offered"))
				case !githubOrg.MatchString(org):
					return no(say("connect.bad-org", "org", jsSlice(org, 60)))
				}
				return nil
			},
			Run: func(c *Ctx) {
				g := c.gh()
				g.ConnectFailed = false
				g.Org = c.e.Org
				g.Attempt, g.Until = ptr(c.now), ptr(c.now+CONNECT_MS)
				g.Detail = ptr(say("connect.browser", "org", c.e.Org))
				c.push(Effect{Do: "connect-github", Org: c.e.Org, Attempt: c.now})
			},
		},
		{
			ID: "GH2", Dim: "need", On: []string{"connect-back"}, From: []string{"waiting-for-browser"}, To: "created", Guard: ours,
			Run: func(c *Ctx) {
				c.gh().Until = ptr(c.now + CONNECT_CHECK_MS)
				c.gh().Detail = ptr(say("connect.checking"))
			},
		},
		{ID: "GH3", Dim: "need", On: []string{"connect-made"}, From: CONNECTING, To: "doing", Guard: ours, Run: func(c *Ctx) { ended(c, say("connect.made", "app", c.e.Slug), false) }},
		{
			// The App came back and was kept just after the connect timed out (GH5): it is GitHub's answer all the same.
			ID: "GH3", Dim: "need", On: []string{"connect-made"}, From: []string{"failed"}, To: "doing",
			Guard: func(c *Ctx) *Why {
				if c.gh().ConnectFailed && samePtr(c.gh().Last, c.e.Attempt) {
					return nil
				}
				return &Why{Why: "earlier-connect", Late: true}
			},
			Run: func(c *Ctx) { ended(c, say("connect.made", "app", c.e.Slug), false) },
		},
		{ID: "GH4", Dim: "need", On: []string{"connect-failed"}, From: CONNECTING, To: "failed", Guard: ours, Run: func(c *Ctx) { ended(c, failedText(c), true) }},
		{
			// The lease ran out: the browser never sent the App back, or checking it took too long.
			ID: "GH5", Dim: "need", On: []string{"tick"}, From: CONNECTING, To: "failed",
			Guard: func(c *Ctx) *Why {
				if c.now >= deref(c.gh().Until) {
					return nil
				}
				return no("lease-current")
			},
			Run: func(c *Ctx) {
				if c.gh().State == "created" {
					ended(c, say("connect.slow", "org", c.gh().Org), true)
				} else {
					ended(c, say("connect.timeout", "org", c.gh().Org), true)
				}
			},
		},
		// taskbox restarted: the page that waited for GitHub went with it.
		{ID: "GH6", Dim: "need", On: []string{"agent-started"}, From: CONNECTING, To: "failed", Guard: notGithub, Run: func(c *Ctx) { ended(c, say("connect.restarted", "org", c.gh().Org), true) }},
		{
			// The Mac slept: the connect's time moves on by it, never past the browser's time from now.
			ID: "GH.woke", Dim: "need", On: []string{"woke"}, From: CONNECTING, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if w := asleep(c); w != nil {
					return w
				}
				return notGithub(c)
			},
			Run: func(c *Ctx) { c.gh().Until = ptr(min(deref(c.gh().Until)+int64(c.e.Slept), c.now+CONNECT_MS)) },
		},
	}
}

// --- Setup steps -----------------------------------------------------------------------------------------

// A step may stay where it is with a new detail; done is final.
var stepMoves = map[string][]string{
	"pending":        {"doing", "waiting-on-you", "failed", "done", "skipped"},
	"doing":          {"doing", "waiting-on-you", "failed", "done", "skipped"},
	"waiting-on-you": {"doing", "waiting-on-you", "failed", "done", "skipped"},
	"failed":         {"doing", "waiting-on-you", "failed", "done", "skipped"},
	"done":           {},
	"skipped":        {"doing", "waiting-on-you", "failed", "skipped", "done"},
}

func setupRows() []Row {
	rows := []Row{
		{
			ID: "SU", Dim: "setup", On: []string{"setup-step"}, From: []string{"pending", "doing", "waiting-on-you", "failed", "done", "skipped"},
			ToFn: func(c *Ctx) string { return c.e.State }, Reaches: STEP_STATES,
			Guard: func(c *Ctx) *Why {
				e := c.e
				switch {
				case c.m.Install.State != "setting-up":
					return no(say("setup.not-setting-up"))
				case e.Step == "account" && e.State == "done" && c.m.Install.Account == nil:
					return no(say("setup.confirm-account"))
				case e.Step == "whole-mac" && e.State == "done" && c.m.Settings.WholeMac == nil:
					return no(say("whole.choose"))
				case e.Step == "whole-mac" && e.State == "skipped" && c.m.Settings.Offers.Host:
					return no(say("whole.choose"))
				}
				var open []string
				for _, s := range SETUP_AFTER[e.Step] {
					if st := c.m.Install.Setup.Step(s).State; st != "done" && st != "skipped" {
						open = append(open, s)
					}
				}
				cur := c.m.Install.Setup.Step(e.Step).State
				if e.State != "pending" && cur == "pending" && len(open) > 0 {
					return no(say("setup.out-of-order", "step", e.Step, "before", strings.Join(open, ", ")))
				}
				if has(stepMoves[cur], e.State) {
					return nil
				}
				return no(say("setup.cant-move", "step", e.Step, "from", cur, "to", e.State))
			},
			Run: func(c *Ctx) { c.m.Install.Setup.Step(c.e.Step).Detail = clonePtr(c.e.Detail) },
		},
		{
			// A read after a connect failed keeps the failure's words and its retry until GitHub is found connected.
			ID: "RQ4", Dim: "need", On: []string{"requirement"}, From: []string{"failed"}, To: KEEP,
			Guard: func(c *Ctx) *Why {
				if c.m.Settings.Needs.Of(c.e.Need).ConnectFailed && c.e.State != "done" {
					return nil
				}
				return no("not-a-failed-connect")
			},
		},
		{
			ID: "RQ", Dim: "need", On: []string{"requirement"}, From: judgedNeeds, ToFn: func(c *Ctx) string { return c.e.State }, Reaches: judgedNeeds,
			Guard: func(c *Ctx) *Why {
				if c.m.Install.Account == nil {
					return no(say("install.not-set-up"))
				}
				if has(CONNECTING, c.e.State) {
					return no("connect-only")
				}
				return nil
			},
			Run: func(c *Ctx) {
				n := c.m.Settings.Needs.Of(c.e.Need)
				if c.e.Detail != nil && *c.e.Detail != "" {
					n.Detail = clonePtr(c.e.Detail)
				} else {
					n.Detail = nil
				}
				n.At = ptr(c.now)
				n.ConnectFailed = false
			},
		},
		{
			// Each start proves GitHub again before any warm VM starts.
			ID: "RQ2", Dim: "need", On: []string{"agent-started"}, From: []string{"done"}, To: "doing", Guard: notGithub,
			Run: func(c *Ctx) { c.m.Settings.Needs.Github.Detail = ptr(say("need.github-checking")) },
		},
		// A read of GitHub that lands while the connect is under way changes nothing.
		{ID: "RQ3", Dim: "need", On: []string{"requirement"}, From: CONNECTING, To: KEEP},
	}
	return append(rows, connectRows()...)
}

// --- Admission -------------------------------------------------------------------------------------------

func pause(c *Ctx) {
	a := &c.m.Admission
	a.Generation++
	a.Since, a.By = c.now, c.who()
	stopWarm(c, "paused")
}

func pausable(c *Ctx) *Why {
	if takesWork(c.m) {
		return nil
	}
	return no(say("install.not-set-up"))
}

// endRunning: pause-now cancels only what runs; waiting items stay queued while paused.
func endRunning(c *Ctx) {
	why := say("admission.paused-now", "who", c.whoName())
	for it := range c.m.Items.Values() {
		if it.State == "starting" || it.State == "running" {
			c.cascade(map[bool]string{true: "W9", false: "W10"}[it.State == "starting"], it.ID, &Cascade{"cancelled", why})
		}
	}
	closeServices(c, "closed", say("admission.paused-now", "who", c.whoName()), nil)
}

func admissionRows() []Row {
	pauseNow := func(c *Ctx) {
		pause(c)
		endRunning(c)
	}
	return []Row{
		{ID: "A1", Dim: "admission", On: []string{"pause"}, From: []string{"open"}, To: "paused", Guard: pausable, Run: pause},
		{ID: "A2", Dim: "admission", On: []string{"pause-now"}, From: []string{"open"}, To: "paused", Guard: pausable, Run: pauseNow},
		{ID: "A3", Dim: "admission", On: []string{"pause-now"}, From: []string{"paused"}, To: "paused", Guard: pausable, Run: pauseNow},
		{
			ID: "A4", Dim: "admission", On: []string{"resume"}, From: []string{"paused"}, To: "open",
			Guard: func(c *Ctx) *Why {
				if g := c.e.Generation; g != nil && *g == c.m.Admission.Generation {
					return nil
				}
				return no(say("admission.paused-again", "by", nameOf(c.m, c.m.Admission.By)))
			},
			Run: func(c *Ctx) { c.m.Admission.Since, c.m.Admission.By = c.now, c.who() },
		},
	}
}
