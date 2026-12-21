package service

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// Setup as the engine's setup machine (setup.ts), driven from the app's window or the CLI. Each step is reported
// as a setup-step fact; the engine moves Install to Installed once every step is done or skipped. The steps are
// judged in the engine's order, and a pass stops at the first step that waits on the person or failed. Steps are
// idempotent, so running setup again resumes there. What each service needs (Tart, GitHub) is judged apart, on the
// agent's turn (resumeNeeds), and never holds the Mac's setup. Everything here runs holding the loop.

// --- The bound account (setup/binding.ts) ---

// MachineBinding is where the pkg records the one account bound to this Mac. Not copy: a path.
const MachineBinding = "/Library/Application Support/Taskbox/binding.json"

// Binding is the account bound to this Mac: the pkg's record, or in a checkout a stand-in in the user's own folder.
type Binding interface {
	Read() *engine.Account
	Write(a engine.Account)
	Machine() bool // the pkg wrote it
}

var guidRe = regexp.MustCompile(`^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$`)

// ParseBinding reads a binding's text, or nil.
func ParseBinding(text []byte) *engine.Account {
	var v struct {
		UID  json.Number `json:"uid"`
		GUID *string     `json:"guid"`
		Name *string     `json:"name"`
	}
	d := json.NewDecoder(strings.NewReader(string(text)))
	d.UseNumber()
	if d.Decode(&v) != nil || v.GUID == nil || v.Name == nil {
		return nil
	}
	uid, err := v.UID.Int64()
	if err != nil || uid <= 0 || !guidRe.MatchString(strings.ToUpper(*v.GUID)) {
		return nil
	}
	return &engine.Account{UID: uid, GUID: strings.ToUpper(*v.GUID), Name: *v.Name}
}

// RootsOnly: root's, and no one else may write it or its folder: anything else could be any account's word.
func RootsOnly(path string, rootUID int) bool {
	for _, p := range []string{path, filepath.Dir(path)} {
		st, err := os.Lstat(p)
		if err != nil || st.Mode()&os.ModeSymlink != 0 || st.Mode().Perm()&0o022 != 0 || ownerOf(st) != rootUID {
			return false
		}
	}
	return true
}

type fileBinding struct {
	user, machine string
	root          int
}

// FileBinding is the binding in files: the pkg's at machine, else the user's own stand-in.
func FileBinding(user, machine string, rootUID int) Binding {
	return fileBinding{user, machine, rootUID}
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func (b fileBinding) Machine() bool { return exists(b.machine) }
func (b fileBinding) Read() *engine.Account {
	if exists(b.machine) {
		if !RootsOnly(b.machine, b.root) {
			return nil
		}
		t, err := os.ReadFile(b.machine)
		if err != nil {
			return nil
		}
		return ParseBinding(t)
	}
	t, err := os.ReadFile(b.user)
	if err != nil {
		return nil
	}
	return ParseBinding(t)
}
func (b fileBinding) Write(a engine.Account) {
	if exists(b.machine) {
		return // the pkg's record is the one; it changes only by Remove and reinstall
	}
	os.MkdirAll(filepath.Dir(b.user), 0o700)
	os.WriteFile(b.user, append(js.Marshal(a), '\n'), 0o600)
}

// --- The pass ---

// SetupAnswers is what the person answered.
type SetupAnswers struct {
	Offers    *engine.Offers
	Account   bool    // yes to running work as this account
	WholeMac  *string // the account whole-Mac work is for, by short name
	AddUser   bool    // open System Settings > Users & Groups
	Tailscale string  // "install" | "later" | ""
}

// SetupAsk is what setup waits for the person to answer.
type SetupAsk struct {
	Account   string    `json:"account,omitempty"`
	Offers    bool      `json:"offers,omitempty"`
	WholeMac  *accounts `json:"wholeMac,omitempty"`
	Tailscale bool      `json:"tailscale,omitempty"`
}

type accounts struct {
	Accounts []string `json:"accounts"`
}

// StepView is one step as setup shows it.
type StepView struct {
	Step   string  `json:"step"`
	State  string  `json:"state"`
	Detail *string `json:"detail,omitempty"`
}

// SetupResult is a pass's answer: the steps, what is offered, whether installed, what it asks; or why not.
type SetupResult struct {
	OK        bool
	Steps     []StepView
	Offered   []engine.OfferRow
	Installed bool
	Ask       *SetupAsk
	Why       string
	Code      string
	Person    string
}

func (r SetupResult) MarshalJSON() ([]byte, error) {
	if !r.OK {
		return no(r.Why, r.Code, r.Person).MarshalJSON()
	}
	o := js.Obj{{K: "ok", V: true}, {K: "steps", V: r.Steps}, {K: "offered", V: r.Offered}, {K: "installed", V: r.Installed}}
	if r.Ask != nil {
		o = append(o, js.KV{K: "ask", V: r.Ask})
	}
	return o.MarshalJSON()
}

func no(why, code, person string) js.Obj {
	o := js.Obj{{K: "ok", V: false}, {K: "why", V: why}}
	if code != "" {
		o = append(o, js.KV{K: "code", V: code})
	}
	if person != "" {
		o = append(o, js.KV{K: "person", V: person})
	}
	return o
}

func refusedOf(a agent.Answer) *SetupResult {
	if a.OK {
		return nil
	}
	return &SetupResult{Why: a.Why, Code: a.Code, Person: a.Person}
}

// Steps is each setup step as setup shows it.
func Steps(a *agent.Agent) []StepView {
	out := make([]StepView, len(engine.SETUP_STEPS))
	for i, s := range engine.SETUP_STEPS {
		r := a.Model.Install.Setup[i]
		out[i] = StepView{Step: s, State: r.State, Detail: r.Detail}
	}
	return out
}

// others is the accounts whole-Mac work may use: this Mac's own people, never the account taskbox runs as.
func (s *Shell) others() ([]engine.Account, string) {
	list, why := onHost2(s, s.host.Accounts)
	if why != "" {
		return nil, copy.Say("whole.cant-list", "why", why)
	}
	m := s.a.Model
	own := m.Install.Account
	out := []engine.Account{}
	for _, x := range list {
		if x.UID != m.Self.UID && (own == nil || (x.UID != own.UID && x.GUID != own.GUID)) {
			out = append(out, x)
		}
	}
	return out, ""
}

func names(list []engine.Account) []string {
	out := make([]string, len(list))
	for i, x := range list {
		out[i] = x.Name
	}
	return out
}

// WholeMacAccount is the account whole-Mac work may use, by the name the person picked, or why not.
func (s *Shell) WholeMacAccount(name string) (*engine.Account, string) {
	m := s.a.Model
	if (m.Install.Account != nil && name == m.Install.Account.Name) || name == m.Self.Name {
		return nil, copy.Say("whole.own-account", "name", name)
	}
	list, why := s.others()
	if why != "" {
		return nil, why
	}
	for _, x := range list {
		if x.Name == name {
			return &x, ""
		}
	}
	return nil, copy.Say("whole.unknown", "name", name)
}

type chose struct {
	added bool
	no    *SetupResult
}

// chooseWholeMac is the person's pick, or Add a user. Nil: nothing was asked.
func (s *Shell) chooseWholeMac(ans SetupAnswers, proof *agent.Proof) *chose {
	if ans.AddUser {
		onHost(s, func() struct{} { s.host.OpenUsers(); return struct{}{} })
		return &chose{added: true}
	}
	if ans.WholeMac == nil {
		return nil
	}
	pick, why := s.WholeMacAccount(*ans.WholeMac)
	if pick == nil {
		return &chose{no: &SetupResult{Why: why}}
	}
	if was := s.a.Model.Settings.WholeMac; was != nil && *was == *pick {
		return &chose{}
	}
	var yes json.RawMessage
	if proof != nil && (proof.Action == "set-whole-mac" || proof.Action == agent.Both) {
		yes = js.Marshal(proof)
	}
	if r := s.a.Local(engine.Event{Type: "set-whole-mac", Account: pick}, yes, nil, nil); !r.OK {
		return &chose{no: refusedOf(r)}
	}
	return &chose{}
}

// judged is one step's judging: its state and words, what it asks; refuse ends the pass with detail; no: why not.
type judged struct {
	state, detail string
	ask           *SetupAsk
	refuse        bool
	no            *SetupResult
}

func (s *Shell) judge(step string, b Binding, ans SetupAnswers, proof *agent.Proof) judged {
	a := s.a
	m := func() *engine.Model { return a.Model }
	switch step {
	case "offers":
		if ans.Offers != nil {
			// Host jobs with the whole-Mac account picked too: both set now, on one yes, checked first.
			var whole *engine.Account
			if ans.Offers.Host && ans.WholeMac != nil && !ans.AddUser {
				w, why := s.WholeMacAccount(*ans.WholeMac)
				if w == nil {
					return judged{no: &SetupResult{Why: why}}
				}
				whole = w
			}
			if whole != nil && proof != nil && proof.Action == agent.Both && !strings.HasSuffix(proof.ID, "|"+whole.Name) {
				return judged{no: &SetupResult{Why: copy.Say("person.other-approval", "type", "set-whole-mac")}}
			}
			var yes json.RawMessage
			if proof != nil && (proof.Action == "set-offers" || (whole != nil && proof.Action == agent.Both)) {
				yes = js.Marshal(proof)
			}
			if r := refusedOf(a.Local(engine.Event{Type: "set-offers", Offers: ans.Offers}, yes, nil, nil)); r != nil {
				if r.Code == "needs-person" && whole != nil {
					r.Person = agent.Both
				}
				return judged{no: r}
			}
			if whole != nil {
				if c := s.chooseWholeMac(ans, proof); c != nil && c.no != nil {
					return judged{no: c.no}
				}
			}
			return judged{state: "done"}
		}
		if m().Install.Setup.Step("offers").State == "done" {
			return judged{state: "done"}
		}
		ask := &SetupAsk{Offers: true}
		if list, why := s.others(); why == "" {
			ask.WholeMac = &accounts{names(list)}
		}
		return judged{state: "waiting-on-you", detail: copy.Say("setup.choose-offers"), ask: ask}
	case "account":
		me, why := onHost2(s, s.host.Account)
		if why != "" {
			return judged{no: &SetupResult{Why: why}}
		}
		var rec *engine.Account
		if b.Machine() {
			rec = b.Read()
			if rec == nil || rec.UID != me.UID || rec.GUID != me.GUID {
				w := copy.Say("setup.no-record")
				if rec != nil {
					w = copy.Say("setup.other-account", "name", rec.Name, "me", me.Name)
				}
				return judged{state: "waiting-on-you", detail: w, refuse: true}
			}
		}
		if r := m().Install.Setup.Step("account"); r.State == "done" {
			return judged{state: "done", detail: deref(r.Detail)}
		}
		if !ans.Account {
			return judged{state: "waiting-on-you", detail: copy.Say("setup.run-as", "name", me.Name), ask: &SetupAsk{Account: me.Name}}
		}
		b.Write(me)
		if r := refusedOf(a.Fact(&engine.Event{Type: "account-read", Account: &me})); r != nil {
			return judged{no: r}
		}
		return judged{state: "done", detail: copy.Say("setup.runs-as", "name", me.Name)}
	case "whole-mac":
		if !m().Settings.Offers.Host {
			return judged{state: "skipped", detail: copy.Say("whole.not-needed")}
		}
		c := s.chooseWholeMac(ans, proof)
		if c != nil && c.no != nil {
			return judged{no: c.no}
		}
		if w := m().Settings.WholeMac; w != nil {
			return judged{state: "done", detail: copy.Say("whole.chosen", "name", w.Name)}
		}
		list, why := s.others()
		if why != "" {
			return judged{state: "failed", detail: why}
		}
		d := copy.Say("whole.choose")
		if c != nil && c.added {
			d = copy.Say("whole.added")
		}
		return judged{state: "waiting-on-you", detail: d, ask: &SetupAsk{WholeMac: &accounts{names(list)}}}
	case "checks":
		o := m().Settings.Offers
		c := onHost(s, func() [2][]string { f, sh := s.host.Checks(o); return [2][]string{f, sh} })
		if len(c[0]) > 0 {
			return judged{state: "failed", detail: strings.Join(c[0], "; ")}
		}
		return judged{state: "done", detail: strings.Join(c[1], "; ")}
	case "tailscale":
		t := onHost(s, s.host.Tailscale)
		if t == "up" {
			return judged{state: "done", detail: copy.Say("setup.tailscale-up")}
		}
		cur := m().Install.Setup.Step("tailscale")
		later := copy.Say("setup.tailscale-later")
		opened := copy.Say("setup.tailscale-opened")
		switch {
		case ans.Tailscale == "later":
			return judged{state: "skipped", detail: later}
		case ans.Tailscale == "install":
			o := onHost(s, s.host.InstallTailscale)
			return judged{state: "waiting-on-you", detail: o + " " + opened, ask: &SetupAsk{Tailscale: true}}
		case cur.State == "skipped":
			if cur.Detail != nil {
				return judged{state: "skipped", detail: *cur.Detail}
			}
			return judged{state: "skipped", detail: later}
		case cur.State == "waiting-on-you" && cur.Detail != nil && strings.HasSuffix(*cur.Detail, opened):
			return judged{state: "waiting-on-you", detail: *cur.Detail, ask: &SetupAsk{Tailscale: true}}
		}
		return judged{state: "waiting-on-you", detail: copy.Say("setup.tailscale-offer", "with", copy.Say("network.with-tailscale"), "without", copy.Say("network.without-tailscale")), ask: &SetupAsk{Tailscale: true}}
	case "agent":
		return judged{state: "done", detail: copy.Say("setup.agent-done")}
	case "pair":
		for p := range m().Machines.Values() {
			if p.State == "ready" {
				return judged{state: "done", detail: copy.Say("setup.paired")}
			}
		}
		return judged{state: "skipped", detail: copy.Say("setup.pair-later")}
	}
	return judged{no: &SetupResult{Why: "no judge for " + step}} // not copy: a programming error
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (s *Shell) setup(b Binding, version string, ans SetupAnswers, proof *agent.Proof) SetupResult {
	a := s.a
	m := func() *engine.Model { return a.Model }
	yes := func(action string) json.RawMessage {
		if proof != nil && proof.Action == action {
			return js.Marshal(proof)
		}
		return nil
	}
	if bound := m().Install.Account; bound != nil && bound.UID != m().Self.UID {
		me, why := onHost2(s, s.host.Account)
		if why != "" {
			return SetupResult{Why: why}
		}
		b := *bound
		gone := onHost(s, func() bool { return s.host.AccountGone(b) })
		if r := refusedOf(a.Local(engine.Event{Type: "set-up-again", Account: &me, BoundAccountGone: gone}, yes("set-up-again"), nil, nil)); r != nil {
			return *r
		}
	}
	if m().Install.State == "not-installed" {
		kept := b.Read()
		macos := onHost(s, s.host.MacOS)
		if r := refusedOf(a.Fact(&engine.Event{Type: "pkg-installed", Version: version, Macos: float64(macos), Kept: kept != nil && kept.UID == m().Self.UID})); r != nil {
			return *r
		}
	}
	done := func(ask *SetupAsk) SetupResult {
		return SetupResult{OK: true, Steps: Steps(a), Offered: engine.OfferRows(a.Model), Installed: m().Install.State == "installed", Ask: ask}
	}
	if m().Install.State != "setting-up" {
		if c := s.chooseWholeMac(ans, proof); c != nil && c.no != nil {
			return *c.no
		}
		return done(nil)
	}
	put := func(step, state, detail string) string {
		cur := m().Install.Setup.Step(step)
		if cur.State == state && deref(cur.Detail) == detail && (cur.Detail != nil) == (detail != "") {
			return ""
		}
		e := &engine.Event{Type: "setup-step", Step: step, State: state}
		if detail != "" {
			e.Detail = &detail
		}
		if r := a.Fact(e); !r.OK {
			return copy.Say("setup.cant-record", "step", step, "why", r.Why)
		}
		return ""
	}
	for _, step := range engine.SETUP_STEPS {
		if step == "installer" {
			continue
		}
		cur := m().Install.Setup.Step(step).State
		if cur == "done" {
			continue
		}
		if cur == "pending" {
			if why := put(step, "doing", ""); why != "" {
				return SetupResult{Why: why}
			}
		}
		j := s.judge(step, b, ans, proof)
		if j.no != nil {
			return *j.no
		}
		if why := put(step, j.state, j.detail); why != "" {
			return SetupResult{Why: why}
		}
		if j.refuse {
			return SetupResult{Why: j.detail}
		}
		if j.state != "done" && j.state != "skipped" {
			return done(j.ask)
		}
	}
	return done(nil)
}

// SetupPass is one pass at a time per Mac: the person's (the app or the CLI) and the agent's own re-judging take turns.
func (s *Shell) SetupPass(b Binding, version string, ans SetupAnswers, proof *agent.Proof) SetupResult {
	prev := s.passLast
	next := agent.NewFuture[struct{}](s.a.Loop())
	s.passLast = next
	s.passOpen++
	defer func() { s.passOpen--; next.Resolve(struct{}{}) }()
	if prev != nil {
		prev.Wait()
	}
	return s.setup(b, version, ans, proof)
}

// ResumeSetup: the agent's turn, once the person has answered setup's questions: a step not done yet is judged
// again, so it ticks off live and setup carries on without anyone pressing anything.
func (s *Shell) ResumeSetup(b Binding, version string) {
	m := s.a.Model
	if m.Install.State != "setting-up" || s.passOpen > 0 {
		return
	}
	for _, x := range []string{"offers", "account", "whole-mac"} {
		if st := m.Install.Setup.Step(x).State; st != "done" && st != "skipped" {
			return
		}
	}
	s.SetupPass(b, version, SetupAnswers{}, nil)
}

// againMs is how soon each need is judged again in each state; 0: never by itself.
var againMs = map[string]map[string]int64{
	"tools":  {"waiting-on-you": 15_000, "failed": 60_000, "done": -1},
	"github": {"waiting-on-you": 15_000, "failed": 60_000, "done": 60_000, "waiting-for-browser": -1, "created": -1},
}

// GithubBlips: GitHub met, then reads that failed by themselves: the need stays met until this many in a row.
const GithubBlips = 3

// ResumeNeeds judges what each offered service needs, on the agent's turn, so it ticks off by itself. One judging
// of each at a time; force reads now, when the person looks.
func (s *Shell) ResumeNeeds(now int64, force ...string) {
	a := s.a
	m := a.Model
	if m.Install.Account == nil || (m.Install.State != "setting-up" && m.Install.State != "installed") {
		return
	}
	o := m.Settings.Offers
	var wanted []string
	if o.Vm || o.Github {
		wanted = append(wanted, "tools")
	}
	if o.Github {
		wanted = append(wanted, "github")
	}
	put := func(need, state, detail string) {
		e := &engine.Event{Type: "requirement", Need: need, State: state}
		if detail != "" {
			e.Detail = &detail
		}
		a.Fact(e)
	}
	var runs []*agent.Future[struct{}]
	for _, need := range wanted {
		cur := a.Model.Settings.Needs.Of(need)
		if going := s.busy[need]; going != nil {
			if slices.Contains(force, need) {
				runs = append(runs, going)
			}
			continue
		}
		again := againMs[need][cur.State]
		if !slices.Contains(force, need) && (again < 0 || now-s.tried[need] < again) {
			continue
		}
		s.tried[need] = now
		state := cur.State
		run := agent.Spawn(a.Loop(), func() struct{} {
			defer delete(s.busy, need)
			if state == "pending" {
				put(need, "doing", "")
			}
			if need == "tools" {
				r := onHost(s, func() struct{ s, d string } { n := s.host.Tools(o); return struct{ s, d string }{n.State, n.Detail} })
				put(need, r.s, r.d)
				return struct{}{}
			}
			r := s.github(func(d string) { put(need, "doing", d) })
			if r.Blip && a.Model.Settings.Needs.Github.State == "done" {
				s.blips++
				if s.blips < GithubBlips {
					if s.blips == 1 {
						a.Deps().Log(copy.Say("need.github-blip", "why", r.Detail, "n", GithubBlips), "", nil)
					}
					return struct{}{}
				}
			}
			if !r.Blip {
				s.blips = 0
			}
			put(need, r.State, r.Detail)
			return struct{}{}
		})
		s.busy[need] = run
		runs = append(runs, run)
	}
	agent.All(runs)
}

var errNoHost = errors.New("no host")
