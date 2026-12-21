// Package engine is taskbox's state machine, ported from src/engine: one Mac's state, changed only by Step. An
// event fires a declared row (tables.go); the invariants are checked on the result; effects come back as data.
// Pure: no files, clock, network or processes. Its behaviour is the TypeScript engine's, proved equal by
// replaying that engine's recorded calls (equal_test.go).
package engine

import (
	"encoding/json"
	"slices"
)

// The dimensions and their states. Stored: written by this Mac only, through declared transitions.
var (
	INSTALL   = []string{"not-installed", "setting-up", "installed", "removing"}
	ADMISSION = []string{"open", "paused"}
	ITEM      = []string{"waiting", "starting", "running", "ending", "done", "failed", "cancelled"}
	MACHINE   = []string{"requested", "ready", "released"}
	SERVICE   = []string{"starting", "live", "closing", "closed", "failed"}
	FINAL     = []string{"done", "failed", "cancelled"}
	ACTIVE    = []string{"starting", "running", "ending"}
	// The ten words every Mac shows for a box.
	WORDS = []string{"Setting up", "Ready", "Running", "Paused", "Updating", "Removing", "Needs you", "Waiting for login", "Offline", "Stopped"}
	// Setup: the Mac's own steps, in order.
	SETUP_STEPS = []string{"installer", "offers", "account", "whole-mac", "checks", "tailscale", "agent", "pair"}
	STEP_STATES = []string{"pending", "doing", "waiting-on-you", "failed", "done", "skipped"}
	NEEDS       = []string{"tools", "github"}
	NEED_STATES = []string{"pending", "doing", "waiting-on-you", "failed", "done", "waiting-for-browser", "created"}
	CONNECTING  = []string{"waiting-for-browser", "created"}
	OFFER_TYPES = []string{"vm", "host", "github"}
	// The states an offer may be in.
	OFFER_STATES    = []string{"waiting-for-setup", "active", "error", "paused"}
	WORK_KINDS      = []string{"macos", "linux", "host"}
	JOB_STEP_STATES = []string{"doing", "done", "failed", "skipped", "stopped"}
	SERVICE_EXITS   = []string{"cloudflare-quick", "cloudflare-named"}
	CHECKS          = []string{"tailscale", "github", "softnet", "disk", "disk-hard", "memory", "macos", "clock", "person-key", "person-handover", "taskbox-memory", "app-memory", "job-stuck", "tls-key", "host-helper", "host-start", "host-account"}
	// The steps each setup step comes after (row SU, invariant 21).
	SETUP_AFTER = map[string][]string{"installer": {}, "offers": {"installer"}, "account": {"offers"}, "whole-mac": {"account"}, "checks": {"whole-mac"}, "tailscale": {"checks"}, "agent": {"tailscale"}, "pair": {"agent"}}
	EFFECTS     = []string{"open-setup", "announce", "unregister-agent", "delete-own-files", "run-removal", "notify", "tell", "start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm", "start-warm", "delete-stale-runners", "show-code", "remove-folder", "connect-github", "log", "log-bug"}
)

const (
	STEPS_MAX        = 100
	STEP_NAME_MAX    = 80
	QUEUED_MAX       = 100
	VM_MEMORY_MIN_GB = 1
)

func IsFinal(s string) bool          { return s == "done" || s == "failed" || s == "cancelled" }
func IsActive(s string) bool         { return s == "starting" || s == "running" || s == "ending" }
func IsOpenService(s string) bool    { return s != "closed" && s != "failed" }
func has(xs []string, x string) bool { return slices.Contains(xs, x) }

// SENDERS: who may send each command, the one list may() checks. owner: only this machine; trusted: the owner or
// any ready machine. Any other event type is a fact, which only this machine's own observers report.
var SENDERS = map[string]string{
	"pause": "trusted", "pause-now": "trusted", "resume": "trusted", "remove": "owner", "cancel-setup": "owner", "set-up-again": "owner",
	"submit": "trusted", "cancel": "trusted", "end": "trusted", "serve": "trusted", "close": "trusted", "extend": "trusted",
	"set-offers": "owner", "set-whole-mac": "owner", "set-export": "owner", "pair": "owner", "confirm-code": "owner", "cancel-pairing": "owner",
	"unpair": "trusted", "hand-over": "trusted", "quit": "owner", "connect-github": "owner",
}

type Account struct {
	UID  int64  `json:"uid"`
	GUID string `json:"guid"`
	Name string `json:"name"`
}

type Self struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	UID  int64  `json:"uid"`
}

type StepRec struct {
	State  string  `json:"state"`
	Detail *string `json:"detail,omitempty"`
}

// Setup is each setup step's state, in SETUP_STEPS order.
type Setup [8]StepRec

func stepIndex(s string) int { return slices.Index(SETUP_STEPS, s) }

// Step is the record of a setup step, or nil for a name that isn't one.
func (s *Setup) Step(name string) *StepRec {
	if i := stepIndex(name); i >= 0 {
		return &s[i]
	}
	return nil
}

func (s Setup) MarshalJSON() ([]byte, error) {
	var o Map[StepRec]
	for i, n := range SETUP_STEPS {
		o.Set(n, s[i])
	}
	return o.MarshalJSON()
}

func (s *Setup) UnmarshalJSON(b []byte) error {
	var o Map[StepRec]
	if err := o.UnmarshalJSON(b); err != nil {
		return err
	}
	for i, n := range SETUP_STEPS {
		s[i] = o.At(n)
	}
	return nil
}

type Removal struct {
	Everything bool   `json:"everything"`
	Step       string `json:"step,omitempty"`
}

type InstallRec struct {
	State   string   `json:"state"`
	Version string   `json:"version"`
	Account *Account `json:"account,omitempty"`
	Setup   Setup    `json:"setup"`
	Removal *Removal `json:"removal,omitempty"`
}

type AdmissionRec struct {
	State      string `json:"state"`
	Generation int64  `json:"generation"`
	Since      int64  `json:"since"`
	By         string `json:"by"`
}

// NeedRec is what a need is, as the shell last judged it, and a connect under way.
type NeedRec struct {
	State         string  `json:"state"`
	Detail        *string `json:"detail,omitempty"`
	At            *int64  `json:"at,omitempty"`
	Org           string  `json:"org,omitempty"`
	Attempt       *int64  `json:"attempt,omitempty"`
	Until         *int64  `json:"until,omitempty"`
	Last          *int64  `json:"last,omitempty"`
	ConnectFailed bool    `json:"connectFailed,omitempty"`
}

type Needs struct {
	Tools  NeedRec `json:"tools"`
	Github NeedRec `json:"github"`
}

// Of is the record of a need by name, or nil.
func (n *Needs) Of(name string) *NeedRec {
	switch name {
	case "tools":
		return &n.Tools
	case "github":
		return &n.Github
	}
	return nil
}

type Offers struct {
	Vm          bool `json:"vm"`
	Host        bool `json:"host"`
	Github      bool `json:"github"`
	NoSecrets   bool `json:"noSecrets"`
	Private     bool `json:"private,omitempty"`
	Diagnostics bool `json:"diagnostics,omitempty"`
}

func (o Offers) of(t string) bool {
	switch t {
	case "vm":
		return o.Vm
	case "host":
		return o.Host
	case "github":
		return o.Github
	}
	return false
}

type Caps struct {
	Macos int64 `json:"macos"`
	Linux int64 `json:"linux"`
	Host  int64 `json:"host"`
}

func (c Caps) Of(kind string) int64 {
	switch kind {
	case "macos":
		return c.Macos
	case "linux":
		return c.Linux
	case "host":
		return c.Host
	}
	return 0
}

type Export struct {
	Endpoint string `json:"endpoint"`
}

type Settings struct {
	Offers   Offers   `json:"offers"`
	WholeMac *Account `json:"wholeMac,omitempty"`
	Caps     Caps     `json:"caps"`
	Needs    Needs    `json:"needs"`
	Export   *Export  `json:"export,omitempty"`
}

type JobStep struct {
	Name  string   `json:"name"`
	State string   `json:"state"`
	At    float64  `json:"at"`
	End   *float64 `json:"end,omitempty"`
}

type JobProgress struct {
	Steps   []JobStep `json:"steps,omitzero"`
	More    *float64  `json:"more,omitempty"`
	Percent *float64  `json:"percent,omitempty"`
	Text    *string   `json:"text,omitempty"`
}

func (p *JobProgress) clone() *JobProgress {
	if p == nil {
		return nil
	}
	c := *p
	c.Steps = slices.Clone(p.Steps)
	for i := range c.Steps {
		if e := c.Steps[i].End; e != nil {
			v := *e
			c.Steps[i].End = &v
		}
	}
	return &c
}

type ItemSpec struct {
	ID        string   `json:"id"`
	Kind      string   `json:"kind"`
	Shape     string   `json:"shape"`
	MemoryGB  float64  `json:"memoryGB"`
	WholeMac  bool     `json:"wholeMac,omitempty"`
	Github    bool     `json:"github,omitempty"`
	Secrets   bool     `json:"secrets,omitempty"`
	NoSecrets bool     `json:"noSecrets,omitempty"`
	Private   bool     `json:"private,omitempty"`
	Rank      *float64 `json:"rank,omitempty"`
	ClassName string   `json:"className,omitempty"`
	MovedFrom string   `json:"movedFrom,omitempty"`
}

type Ending struct {
	To     string `json:"to"`
	Reason string `json:"reason"`
}

type NoRoom struct {
	Why   string `json:"why"`
	Until int64  `json:"until"`
	Tries int64  `json:"tries"`
}

type Item struct {
	ItemSpec
	State     string       `json:"state"`
	From      string       `json:"from"`
	QueuedAt  int64        `json:"queuedAt"`
	Since     int64        `json:"since"`
	Lease     *int64       `json:"lease,omitempty"`
	Deadline  *int64       `json:"deadline,omitempty"`
	Ran       bool         `json:"ran"`
	StartedAt *int64       `json:"startedAt,omitempty"`
	VM        string       `json:"vm,omitempty"`
	Ending    *Ending      `json:"ending,omitempty"`
	Reason    string       `json:"reason,omitempty"`
	Doing     string       `json:"doing,omitempty"`
	Progress  *JobProgress `json:"progress,omitempty"`
	NoRoom    *NoRoom      `json:"noRoom,omitempty"`
	FilesGone bool         `json:"filesGone,omitempty"`
}

func (i *Item) clone() *Item {
	c := *i
	c.Rank = clonePtr(i.Rank)
	c.Lease, c.Deadline, c.StartedAt = clonePtr(i.Lease), clonePtr(i.Deadline), clonePtr(i.StartedAt)
	c.Ending, c.NoRoom = clonePtr(i.Ending), clonePtr(i.NoRoom)
	c.Progress = i.Progress.clone()
	return &c
}

type ServiceSpec struct {
	ID        string  `json:"id"`
	Port      float64 `json:"port"`
	MemoryGB  float64 `json:"memoryGB"`
	ForMs     float64 `json:"forMs"`
	Exit      string  `json:"exit"`
	Domain    string  `json:"domain,omitempty"`
	Token     bool    `json:"token,omitempty"`
	NoSecrets bool    `json:"noSecrets,omitempty"`
}

type Service struct {
	ServiceSpec
	State     string  `json:"state"`
	From      string  `json:"from"`
	Since     int64   `json:"since"`
	StartedAt int64   `json:"startedAt"`
	Until     int64   `json:"until"`
	Counted   *int64  `json:"counted,omitempty"`
	VM        string  `json:"vm"`
	Lease     *int64  `json:"lease,omitempty"`
	URL       string  `json:"url,omitempty"`
	CheckedAt *int64  `json:"checkedAt,omitempty"`
	Ending    *Ending `json:"ending,omitempty"`
	Reason    string  `json:"reason,omitempty"`
	Doing     string  `json:"doing,omitempty"`
}

func (s *Service) clone() *Service {
	c := *s
	c.Counted, c.Lease, c.CheckedAt, c.Ending = clonePtr(s.Counted), clonePtr(s.Lease), clonePtr(s.CheckedAt), clonePtr(s.Ending)
	return &c
}

// Warm is a runner VM waiting for GitHub to hand it a job: it holds capacity, and is not an item.
type Warm struct {
	VM       string  `json:"vm"`
	Kind     string  `json:"kind"`
	MemoryGB float64 `json:"memoryGB"`
	Since    int64   `json:"since"`
	Ending   string  `json:"ending,omitempty"`
}

type StatusItem struct {
	ID      string   `json:"id"`
	State   string   `json:"state"`
	From    string   `json:"from"`
	Kind    string   `json:"kind"`
	Reason  string   `json:"reason,omitempty"`
	Step    string   `json:"step,omitempty"`
	N       *int64   `json:"n,omitempty"`
	Percent *float64 `json:"percent,omitempty"`
	Text    string   `json:"text,omitempty"`
	Private bool     `json:"private,omitempty"`
}

type StatusService struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	From   string `json:"from"`
	Until  int64  `json:"until"`
	URL    string `json:"url,omitempty"`
	Reason string `json:"reason,omitempty"`
}

type SetupProgress struct {
	N       int64  `json:"n"`
	Of      int64  `json:"of"`
	Waiting string `json:"waiting,omitempty"`
}

type OfferStateRow struct {
	Type  string `json:"type"`
	State string `json:"state"`
}

// StatusAnswer is what a box tells its paired Macs (status --json).
type StatusAnswer struct {
	Name         string            `json:"name"`
	Account      string            `json:"account"`
	Version      string            `json:"version"`
	Protocol     int64             `json:"protocol"`
	Sleeps       bool              `json:"sleeps"`
	FileVault    bool              `json:"fileVault,omitempty"`
	Install      string            `json:"install"`
	UpdateTo     string            `json:"updateTo,omitempty"`
	Removing     string            `json:"removing,omitempty"`
	Setup        *SetupProgress    `json:"setup,omitempty"`
	Admission    string            `json:"admission"`
	Generation   int64             `json:"generation"`
	PausedBy     string            `json:"pausedBy,omitempty"`
	PausedSince  *int64            `json:"pausedSince,omitempty"`
	Health       string            `json:"health"`
	Failing      []string          `json:"failing,omitzero"`
	Stuck        []string          `json:"stuck,omitzero"`
	Capacity     string            `json:"capacity"`
	FullKinds    []string          `json:"fullKinds,omitzero"`
	OutsideVms   int64             `json:"outsideVms"`
	Warm         int64             `json:"warm,omitempty"`
	WarmStopping int64             `json:"warmStopping,omitempty"`
	Items        []StatusItem      `json:"items,omitzero"`
	Older        int64             `json:"older,omitempty"`
	Stopped      bool              `json:"stopped,omitempty"`
	Services     []StatusService   `json:"services,omitzero"`
	Offered      []OfferStateRow   `json:"offered,omitzero"`
	NoSecrets    bool              `json:"noSecrets,omitempty"`
	Private      bool              `json:"private,omitempty"`
	Diagnostics  bool              `json:"diagnostics,omitempty"`
	Names        map[string]string `json:"names,omitempty"`
}

type Read struct {
	At       int64        `json:"at"`
	Protocol int64        `json:"protocol"`
	Status   StatusAnswer `json:"status"`
	Heard    *int64       `json:"heard,omitempty"`
}

// Machine is another Mac, paired with the code on both screens.
type Machine struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Via           string   `json:"via"`
	State         string   `json:"state"`
	Key           string   `json:"key,omitempty"`
	PersonKey     string   `json:"personKey,omitempty"`
	Owner         string   `json:"owner,omitempty"`
	Handover      string   `json:"handover,omitempty"`
	AskedKey      string   `json:"askedKey,omitempty"`
	AskedPerson   string   `json:"askedPerson,omitempty"`
	Code          string   `json:"code,omitempty"`
	CodeSince     *int64   `json:"codeSince,omitempty"`
	Asked         bool     `json:"asked,omitempty"`
	WatchingSince int64    `json:"watchingSince"`
	Read          *Read    `json:"read,omitempty"`
	Told          []string `json:"told,omitzero"`
}

func (p *Machine) clone() *Machine {
	c := *p
	c.CodeSince = clonePtr(p.CodeSince)
	c.Told = slices.Clone(p.Told)
	if p.Read != nil {
		r := *p.Read
		r.Heard = clonePtr(p.Read.Heard)
		// A read is replaced whole, never changed in place, but heard: its status is shared.
		c.Read = &r
	}
	return &c
}

type VM struct {
	Name     string  `json:"name"`
	OS       string  `json:"os"`
	Taskbox  bool    `json:"taskbox"`
	MemoryGB float64 `json:"memoryGB"`
}

type Beat struct {
	Until int64 `json:"until"`
}

type Restarts struct {
	Count int64 `json:"count"`
	Since int64 `json:"since"`
}

type Network struct {
	SelfOnline bool            `json:"selfOnline"`
	Linked     *bool           `json:"linked,omitempty"`
	Peers      map[string]bool `json:"peers"`
	// Blocked is the port each machine's connects time out at, though the network lists it online (peer.ts).
	Blocked map[string]int64 `json:"blocked,omitempty"`
}

type Cut struct {
	Since int64  `json:"since"`
	Why   string `json:"why"`
}

type Sleep struct {
	At int64 `json:"at"`
	Ms int64 `json:"ms"`
}

type Disk struct {
	Free float64 `json:"free"`
	Need float64 `json:"need"`
}

// Facts is what this Mac observes about itself and the network: replaced by each facts event, never stored.
type Facts struct {
	VMs        []VM      `json:"vms,omitzero"`
	RamGB      float64   `json:"ramGB"`
	Failing    []string  `json:"failing,omitzero"`
	Stuck      []string  `json:"stuck,omitzero"`
	Beat       *Beat     `json:"beat,omitempty"`
	Restarts   *Restarts `json:"restarts,omitempty"`
	Network    Network   `json:"network"`
	Cut        *Cut      `json:"cut,omitempty"`
	CutOff     []Sleep   `json:"cutOff,omitzero"`
	Sleeps     bool      `json:"sleeps"`
	FileVault  *bool     `json:"fileVault,omitempty"`
	Disk       *Disk     `json:"disk,omitempty"`
	Quitting   bool      `json:"quitting,omitempty"`
	Restarting bool      `json:"restarting,omitempty"`
	Slept      []Sleep   `json:"slept,omitzero"`
}

// FactsPatch is a facts event's part of Facts: each field given replaces this Mac's.
type FactsPatch struct {
	VMs        *[]VM     `json:"vms,omitempty"`
	RamGB      *float64  `json:"ramGB,omitempty"`
	Failing    *[]string `json:"failing,omitempty"`
	Stuck      *[]string `json:"stuck,omitempty"`
	Beat       *Beat     `json:"beat,omitempty"`
	Restarts   *Restarts `json:"restarts,omitempty"`
	Network    *Network  `json:"network,omitempty"`
	Cut        *Cut      `json:"cut,omitempty"`
	CutOff     *[]Sleep  `json:"cutOff,omitempty"`
	Sleeps     *bool     `json:"sleeps,omitempty"`
	FileVault  *bool     `json:"fileVault,omitempty"`
	Disk       *Disk     `json:"disk,omitempty"`
	Quitting   *bool     `json:"quitting,omitempty"`
	Restarting *bool     `json:"restarting,omitempty"`
	Slept      *[]Sleep  `json:"slept,omitempty"`
}

func (f Facts) apply(p *FactsPatch) Facts {
	if p == nil {
		return f
	}
	set := func(dst *[]string, src *[]string) {
		if src != nil {
			*dst = *src
		}
	}
	if p.VMs != nil {
		f.VMs = *p.VMs
	}
	if p.RamGB != nil {
		f.RamGB = *p.RamGB
	}
	set(&f.Failing, p.Failing)
	set(&f.Stuck, p.Stuck)
	if p.Beat != nil {
		f.Beat = p.Beat
	}
	if p.Restarts != nil {
		f.Restarts = p.Restarts
	}
	if p.Network != nil {
		f.Network = *p.Network
	}
	if p.Cut != nil {
		f.Cut = p.Cut
	}
	if p.CutOff != nil {
		f.CutOff = *p.CutOff
	}
	if p.Sleeps != nil {
		f.Sleeps = *p.Sleeps
	}
	if p.FileVault != nil {
		f.FileVault = p.FileVault
	}
	if p.Disk != nil {
		f.Disk = p.Disk
	}
	if p.Quitting != nil {
		f.Quitting = *p.Quitting
	}
	if p.Restarting != nil {
		f.Restarting = *p.Restarting
	}
	if p.Slept != nil {
		f.Slept = *p.Slept
	}
	return f
}

// Model is one machine's whole state. Facts are observed and never stored.
type Model struct {
	Self      Self          `json:"self"`
	Install   InstallRec    `json:"install"`
	Admission AdmissionRec  `json:"admission"`
	Items     Map[*Item]    `json:"items"`
	Services  Map[*Service] `json:"services"`
	Warm      Map[*Warm]    `json:"warm"`
	Machines  Map[*Machine] `json:"machines"`
	Settings  Settings      `json:"settings"`
	Facts     Facts         `json:"facts"`
	// extra: keys a model read from JSON had beside these (invariant 1 names them).
	extra []string
}

var modelKeys = []string{"self", "install", "admission", "items", "services", "warm", "machines", "settings", "facts"}

// UnmarshalJSON reads a model, noting any key it doesn't have (invariant 1).
func (m *Model) UnmarshalJSON(b []byte) error {
	type plain Model
	var p plain
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	var keys Map[json.RawMessage]
	if err := json.Unmarshal(b, &keys); err != nil {
		return err
	}
	*m = Model(p)
	for _, k := range keys.Keys() {
		if !has(modelKeys, k) {
			m.extra = append(m.extra, k)
		}
	}
	return nil
}

// Clone is a deep copy of the model: the engine changes only a copy, so a model it was given never changes.
func (m *Model) Clone() *Model {
	c := *m
	c.Install.Account = clonePtr(m.Install.Account)
	c.Install.Removal = clonePtr(m.Install.Removal)
	for i := range c.Install.Setup {
		c.Install.Setup[i].Detail = clonePtr(m.Install.Setup[i].Detail)
	}
	c.Items = m.Items.Clone((*Item).clone)
	c.Services = m.Services.Clone((*Service).clone)
	c.Warm = m.Warm.Clone(func(w *Warm) *Warm { x := *w; return &x })
	c.Machines = m.Machines.Clone((*Machine).clone)
	c.Settings.WholeMac = clonePtr(m.Settings.WholeMac)
	c.Settings.Export = clonePtr(m.Settings.Export)
	c.Settings.Needs.Tools = m.Settings.Needs.Tools.clone()
	c.Settings.Needs.Github = m.Settings.Needs.Github.clone()
	c.extra = slices.Clone(m.extra)
	// Facts are replaced whole by each row that changes them, never changed in place.
	return &c
}

func (n NeedRec) clone() NeedRec {
	n.Detail, n.At, n.Attempt, n.Until, n.Last = clonePtr(n.Detail), clonePtr(n.At), clonePtr(n.Attempt), clonePtr(n.Until), clonePtr(n.Last)
	return n
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func ptr[T any](v T) *T { return &v }

// By is who sent a command: the machine it was signed at, the key the shell verified, when, and whether a
// person confirmed it there.
type By struct {
	Machine string `json:"machine"`
	Key     string `json:"key,omitempty"`
	At      int64  `json:"at"`
	Person  bool   `json:"person,omitempty"`
}

// CapsIn is a set-offers event's caps, each checked before it is taken.
type CapsIn struct {
	Macos *float64 `json:"macos,omitempty"`
	Linux *float64 `json:"linux,omitempty"`
	Host  *float64 `json:"host,omitempty"`
}

func (c *CapsIn) of(kind string) *float64 {
	switch kind {
	case "macos":
		return c.Macos
	case "linux":
		return c.Linux
	case "host":
		return c.Host
	}
	return nil
}

// Event is a command (By set) or a fact, by Type; each type uses its own fields (src/engine/types.ts).
type Event struct {
	Type string `json:"type"`
	By   *By    `json:"by,omitempty"`
	// Commands.
	Generation       *int64       `json:"generation,omitempty"`
	Now              bool         `json:"now,omitempty"`
	Everything       bool         `json:"everything,omitempty"`
	Account          *Account     `json:"account,omitempty"`
	BoundAccountGone bool         `json:"boundAccountGone,omitempty"`
	Item             *ItemSpec    `json:"item,omitempty"`
	ID               string       `json:"id,omitempty"`
	Service          *ServiceSpec `json:"service,omitempty"`
	ForMs            *float64     `json:"forMs,omitempty"`
	Offers           *Offers      `json:"offers,omitempty"`
	Caps             *CapsIn      `json:"caps,omitempty"`
	Endpoint         *string      `json:"endpoint,omitempty"`
	Peer             string       `json:"peer,omitempty"`
	Name             string       `json:"name,omitempty"`
	Code             string       `json:"code,omitempty"`
	Key              string       `json:"key,omitempty"`
	Person           string       `json:"person,omitempty"`
	Old              string       `json:"old,omitempty"`
	New              string       `json:"new,omitempty"`
	Sig              string       `json:"sig,omitempty"`
	Org              string       `json:"org,omitempty"`
	// Facts.
	Facts           *FactsPatch   `json:"facts,omitempty"`
	Version         string        `json:"version,omitempty"`
	Macos           float64       `json:"macos,omitempty"`
	Kept            bool          `json:"kept,omitempty"`
	Step            string        `json:"step,omitempty"`
	State           string        `json:"state,omitempty"`
	Detail          *string       `json:"detail,omitempty"`
	Need            string        `json:"need,omitempty"`
	Attempt         *int64        `json:"attempt,omitempty"`
	Slug            string        `json:"slug,omitempty"`
	Reason          string        `json:"reason,omitempty"`
	App             string        `json:"app,omitempty"`
	Why             *string       `json:"why,omitempty"`
	Owner           string        `json:"owner,omitempty"`
	Text            string        `json:"text,omitempty"`
	Alive           []string      `json:"alive,omitzero"`
	Slept           float64       `json:"slept,omitempty"`
	Result          string        `json:"result,omitempty"`
	Until           int64         `json:"until,omitempty"`
	Doing           *string       `json:"doing,omitempty"`
	Progress        *JobProgress  `json:"progress,omitempty"`
	URL             string        `json:"url,omitempty"`
	OK              bool          `json:"ok,omitempty"`
	Offline         bool          `json:"offline,omitempty"`
	VM              string        `json:"vm,omitempty"`
	Kind            string        `json:"kind,omitempty"`
	MemoryGB        float64       `json:"memoryGB,omitempty"`
	RepoUsesSecrets bool          `json:"repoUsesSecrets,omitempty"`
	Protocol        int64         `json:"protocol,omitempty"`
	Status          *StatusAnswer `json:"status,omitempty"`
	Lost            bool          `json:"lost,omitempty"`
}

// IsCommand is whether the event was sent by someone (it carries By), not observed here.
func (e *Event) IsCommand() bool { return e.By != nil }

// Effect is what the shell is asked to do, by Do; each kind uses its own fields. The engine never does any of it.
type Effect struct {
	Do         string `json:"do"`
	What       string `json:"what,omitempty"`
	Everything bool   `json:"everything,omitempty"`
	Text       string `json:"text,omitempty"`
	Machine    string `json:"machine,omitempty"`
	ID         string `json:"id,omitempty"`
	VM         string `json:"vm,omitempty"`
	Why        string `json:"why,omitempty"`
	Kind       string `json:"kind,omitempty"`
	Peer       string `json:"peer,omitempty"`
	Code       string `json:"code,omitempty"`
	Asked      bool   `json:"asked,omitempty"`
	Org        string `json:"org,omitempty"`
	Attempt    int64  `json:"attempt,omitempty"`
}
