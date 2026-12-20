package engine

import (
	"encoding/json"
	"slices"
)

// A state saved by an earlier version, brought up to this one's: see src/engine/migrate.ts for each step's
// history. Migrate takes the saved JSON as it was written.

type oldPeer struct {
	Name          string   `json:"name"`
	Pairing       string   `json:"pairing"`
	Key           string   `json:"key"`
	PersonKey     string   `json:"personKey"`
	Handover      string   `json:"handover"`
	WatchingSince int64    `json:"watchingSince"`
	Told          []string `json:"told"`
}

type savedOffers struct {
	Vm, Host, Github, NoSecrets, Private, Diagnostics *bool
}

func (o *savedOffers) UnmarshalJSON(b []byte) error {
	var x struct {
		Vm          *bool `json:"vm"`
		Host        *bool `json:"host"`
		Github      *bool `json:"github"`
		NoSecrets   *bool `json:"noSecrets"`
		Private     *bool `json:"private"`
		Diagnostics *bool `json:"diagnostics"`
	}
	err := json.Unmarshal(b, &x)
	*o = savedOffers{x.Vm, x.Host, x.Github, x.NoSecrets, x.Private, x.Diagnostics}
	return err
}

type saved struct {
	Self struct {
		Name string `json:"name"`
	} `json:"self"`
	Install struct {
		State   string                     `json:"state"`
		Version string                     `json:"version"`
		Account *Account                   `json:"account"`
		Removal *Removal                   `json:"removal"`
		Setup   map[string]json.RawMessage `json:"setup"`
	} `json:"install"`
	Admission AdmissionRec   `json:"admission"`
	Items     Map[*Item]     `json:"items"`
	Services  Map[*Service]  `json:"services"`
	Warm      Map[*Warm]     `json:"warm"`
	Machines  *Map[*Machine] `json:"machines"`
	Peers     Map[*oldPeer]  `json:"peers"`
	Settings  *struct {
		Offers   *savedOffers `json:"offers"`
		WholeMac *Account     `json:"wholeMac"`
		Caps     *Caps        `json:"caps"`
		Needs    *Needs       `json:"needs"`
		Export   *Export      `json:"export"`
	} `json:"settings"`
}

var savedKeys = []string{"self", "install", "admission", "items", "services", "warm", "machines", "peers", "settings", "facts"}

// Migrate brings a state saved by an earlier version up to this one's, onto fresh (this machine's new model).
func Migrate(raw []byte, fresh *Model) (*Model, error) {
	var m saved
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	var top Map[json.RawMessage]
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, err
	}
	old := map[string]*StepRec{}
	for k, v := range m.Install.Setup {
		if string(v) == "null" {
			continue
		}
		var s StepRec
		if err := json.Unmarshal(v, &s); err != nil {
			return nil, err
		}
		old[k] = &s
	}
	var setup Setup
	for i, s := range SETUP_STEPS {
		if o := old[s]; o != nil {
			setup[i] = *o
		} else {
			setup[i] = fresh.Install.Setup[i]
			setup[i].Detail = clonePtr(setup[i].Detail)
		}
	}
	offers := fresh.Settings.Offers
	if s := m.Settings; s != nil && s.Offers != nil {
		for _, f := range []struct {
			to   *bool
			from *bool
		}{{&offers.Vm, s.Offers.Vm}, {&offers.Host, s.Offers.Host}, {&offers.Github, s.Offers.Github}, {&offers.NoSecrets, s.Offers.NoSecrets}, {&offers.Private, s.Offers.Private}, {&offers.Diagnostics, s.Offers.Diagnostics}} {
			if f.from != nil {
				*f.to = *f.from
			}
		}
	}
	// An old step's state carries over; its words don't (they named a placeholder): the shell judges it again.
	var needs Needs
	if m.Settings != nil && m.Settings.Needs != nil {
		needs = *m.Settings.Needs
	} else {
		needs = freshNeeds()
		for _, n := range NEEDS {
			if o := old[n]; o != nil && o.State != "" && o.State != "skipped" && has(NEED_STATES, o.State) {
				*needs.Of(n) = NeedRec{State: o.State}
			}
		}
	}
	state := m.Install.State
	_, oldTools := m.Install.Setup["tools"]
	_, oldGithub := m.Install.Setup["github"]
	held := state == "setting-up" && m.Install.Account != nil && (oldTools || oldGithub)
	for _, s := range []string{"installer", "offers", "account", "checks", "tailscale"} {
		if st := setup.Step(s).State; st != "done" && st != "skipped" {
			held = false
		}
	}
	if state == "setting-up" && setup.Step("checks").State == "failed" {
		*setup.Step("checks") = StepRec{State: "doing"}
	}
	if old["whole-mac"] == nil {
		later := false
		for _, s := range SETUP_STEPS[stepIndex("whole-mac")+1:] {
			later = later || setup.Step(s).State != "pending"
		}
		if state != "setting-up" || later {
			if state == "setting-up" && offers.Host && !held {
				*setup.Step("whole-mac") = StepRec{State: "doing"}
			} else {
				*setup.Step("whole-mac") = StepRec{State: "skipped", Detail: ptr(say("whole.choose"))}
			}
		}
	}
	if held {
		if setup.Step("agent").State != "done" {
			*setup.Step("agent") = StepRec{State: "done", Detail: ptr(say("setup.agent-done"))}
		}
		if setup.Step("pair").State != "done" {
			*setup.Step("pair") = StepRec{State: "skipped", Detail: ptr(say("setup.pair-later"))}
		}
	}
	settings := fresh.Settings
	if s := m.Settings; s != nil {
		if s.Caps != nil {
			settings.Caps = *s.Caps
		}
		settings.WholeMac, settings.Export = s.WholeMac, s.Export
	}
	settings.Offers, settings.Needs = offers, needs
	if state == "updating" {
		state = "installed"
	}
	ids := idsOf(m.Self.Name, &m.Peers, fresh.Self.ID)
	to := func(name string) string {
		if id, ok := ids[name]; ok {
			return id
		}
		return name
	}
	for it := range m.Items.Values() {
		itemOf(it, to)
	}
	for sv := range m.Services.Values() {
		sv.From = to(sv.From)
	}
	out := &Model{
		Self:      fresh.Self,
		Install:   InstallRec{State: state, Version: m.Install.Version, Account: m.Install.Account, Setup: setup, Removal: m.Install.Removal},
		Admission: m.Admission,
		Items:     m.Items, Services: m.Services, Warm: m.Warm,
		Settings: settings,
		Facts:    fresh.Facts,
	}
	out.Admission.By = to(m.Admission.By)
	if m.Machines != nil {
		out.Machines = *m.Machines
	} else {
		out.Machines = machinesOf(&m.Peers)
	}
	for _, k := range top.Keys() {
		if !has(savedKeys, k) {
			out.extra = append(out.extra, k)
		}
	}
	return out, nil
}

func paired(p *oldPeer) bool {
	return p.Key != "" && (p.Pairing == "paired" || p.Pairing == "key-changed")
}

// idsOf is each name a saved state used for a machine, to its id: this one's, GitHub's, and each paired one's by
// the key it pinned. This one's and GitHub's go last: a paired Mac that had either name never takes this one's work.
func idsOf(self string, peers *Map[*oldPeer], selfID string) map[string]string {
	ids := map[string]string{}
	for name, p := range peers.All() {
		if paired(p) {
			ids[name] = MachineID(p.Key)
		}
	}
	ids[self], ids["github"] = selfID, selfID
	return ids
}

func machinesOf(peers *Map[*oldPeer]) Map[*Machine] {
	var out Map[*Machine]
	for p := range peers.Values() {
		if !paired(p) {
			continue
		}
		id := MachineID(p.Key)
		m := &Machine{ID: id, Name: p.Name, Via: "paired", State: "ready", Key: p.Key, WatchingSince: p.WatchingSince, Handover: p.Handover, Told: slices.Clone(p.Told)}
		if p.PersonKey != "" {
			m.PersonKey, m.Owner = p.PersonKey, PersonID(p.PersonKey)
		}
		out.Set(id, m)
	}
	return out
}

// itemOf: what was denied was cancelled; what was still asking had no yes, so it is cancelled too, saying so.
func itemOf(it *Item, to func(string) string) {
	asking := it.State == "asking"
	if asking || it.State == "denied" {
		it.State = "cancelled"
	}
	it.From = to(it.From)
	if asking {
		it.Lease = nil
		it.Reason = say("item.asking-dropped")
	}
}
