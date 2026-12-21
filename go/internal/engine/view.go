package engine

import (
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// What every Mac shows, derived from the states and never stored: the status answer a box gives its peers, the
// headline (one of ten words, first rule that matches wins), what needs a person, and the alarms.

type Headline struct {
	Word   string `json:"word"`
	Detail string `json:"detail"`
	More   string `json:"more,omitempty"`
	Here   bool   `json:"here,omitempty"`
	Action string `json:"action,omitempty"`
	Since  *int64 `json:"since,omitempty"`
	AsOf   *int64 `json:"asOf,omitempty"`
	Grey   bool   `json:"grey,omitempty"`
}

// WaitingFor is what a waiting item waits for, worked out now: why it can't start, and for whole-Mac work, what
// holds the Mac. Any other item: its reason.
func WaitingFor(m *Model, it *Item, now int64) string {
	if it.State != "waiting" {
		return it.Reason
	}
	why := canStart(m, it.work(), now)
	if why == "" {
		why = noRoomYet(it, now)
	}
	if why == "" {
		return say("item.starting-next")
	}
	if !it.WholeMac {
		return why
	}
	s := status(m, now, false)
	s.Items = slices.DeleteFunc(s.Items, func(i StatusItem) bool { return i.ID == it.ID })
	if held := running(&s); len(held) > 0 {
		return why + ": " + strings.Join(held, "; ")
	}
	return why
}

// Status is the answer to status --json: what this box tells its paired Macs.
func Status(m *Model, now int64) StatusAnswer { return status(m, now, true) }

func status(m *Model, now int64, reasons bool) StatusAnswer {
	steps := SETUP_STEPS[1:]
	at := slices.IndexFunc(steps, func(s string) bool { st := m.Install.Setup.Step(s).State; return st != "done" && st != "skipped" })
	capState, full := Capacity(m)
	shown, older := shownItems(m, now)
	services := shownServices(m, now)
	s := StatusAnswer{
		Name: m.Self.Name, Version: m.Install.Version, Protocol: PROTOCOL, Sleeps: m.Facts.Sleeps, Install: m.Install.State,
		Admission: m.Admission.State, Generation: m.Admission.Generation, Health: "ok", Failing: slices.Clone(m.Facts.Failing),
		Capacity: capState, FullKinds: full, OutsideVms: int64(len(load(m).Outside)), Older: int64(older),
		Items: make([]StatusItem, 0, len(shown)), Services: make([]StatusService, 0, len(services)),
	}
	if s.Failing == nil {
		s.Failing = []string{}
	}
	if a := m.Install.Account; a != nil {
		s.Account = a.Name
	}
	if fv := m.Facts.FileVault; fv != nil {
		s.FileVault = *fv
	}
	if r := m.Install.Removal; m.Install.State == "removing" && r != nil {
		s.Removing = r.Step
	}
	if m.Install.State == "setting-up" {
		p := &SetupProgress{N: int64(len(steps)), Of: int64(len(steps))}
		if at >= 0 {
			p.N = int64(at + 1)
			if st := m.Install.Setup.Step(steps[at]); st.State == "waiting-on-you" {
				p.Waiting = steps[at]
				if st.Detail != nil {
					p.Waiting = *st.Detail
				}
			}
		}
		s.Setup = p
	}
	if m.Admission.State == "paused" {
		s.PausedBy, s.PausedSince = nameOf(m, m.Admission.By), ptr(m.Admission.Since)
	}
	if m.Install.State == "installed" {
		s.Health = Health(m, now)
	}
	if has(m.Facts.Failing, "job-stuck") && len(m.Facts.Stuck) > 0 {
		s.Stuck = slices.Clone(m.Facts.Stuck)
	}
	for w := range m.Warm.Values() {
		s.Warm++
		if w.Ending != "" {
			s.WarmStopping++
		}
	}
	names := map[string]string{}
	for _, i := range shown {
		s.Items = append(s.Items, itemRow(m, i, now, reasons))
		names[i.From] = nameOf(m, i.From)
	}
	for _, v := range services {
		row := StatusService{ID: v.ID, State: v.State, From: v.From, Until: v.Until, URL: v.URL, Reason: v.Reason}
		if v.State == "starting" && v.Doing != "" {
			row.Reason = v.Doing
		} else if v.Reason == "" && v.Ending != nil {
			row.Reason = v.Ending.Reason
		}
		s.Services = append(s.Services, row)
		names[v.From] = nameOf(m, v.From)
	}
	if m.Install.State != "not-installed" {
		s.Offered = []OfferStateRow{}
		for _, r := range OfferRows(m) {
			s.Offered = append(s.Offered, OfferStateRow{r.Type, r.State})
		}
		s.NoSecrets, s.Private, s.Diagnostics = m.Settings.Offers.NoSecrets, m.Settings.Offers.Private, m.Settings.Offers.Diagnostics
	}
	if len(names) > 0 {
		s.Names = names
	}
	return s
}

// What status carries of finished work: the last day's, newest first, at most RECENT_MAX. Every open item is
// always there. older: the finished items left out.
const (
	RECENT_MS  = 24 * 60 * 60_000
	RECENT_MAX = 200
	PAGE_MAX   = 200
)

func newest[T interface {
	since() int64
	id() string
}](a, b T) int {
	switch {
	case a.since() != b.since():
		return sign(float64(b.since() - a.since()))
	case a.id() < b.id():
		return 1
	case a.id() > b.id():
		return -1
	}
	return 0
}

func (i *Item) since() int64    { return i.Since }
func (i *Item) id() string      { return i.ID }
func (s *Service) since() int64 { return s.Since }
func (s *Service) id() string   { return s.ID }

// ShownItems is the items status shows, and how many finished ones it leaves out.
func ShownItems(m *Model, now int64) ([]*Item, int) { return shownItems(m, now) }

func shownItems(m *Model, now int64) ([]*Item, int) {
	var finished []*Item
	for i := range m.Items.Values() {
		if IsFinal(i.State) {
			finished = append(finished, i)
		}
	}
	slices.SortStableFunc(finished, newest[*Item])
	recent := map[string]bool{}
	for _, i := range finished {
		if len(recent) >= RECENT_MAX {
			break
		}
		if now-i.Since < RECENT_MS {
			recent[i.ID] = true
		}
	}
	out := make([]*Item, 0, m.Items.Len()-len(finished)+len(recent))
	for i := range m.Items.Values() {
		if !IsFinal(i.State) || recent[i.ID] {
			out = append(out, i)
		}
	}
	return out, len(finished) - len(recent)
}

func shownServices(m *Model, now int64) []*Service {
	var closed []*Service
	for s := range m.Services.Values() {
		if !IsOpenService(s.State) {
			closed = append(closed, s)
		}
	}
	slices.SortStableFunc(closed, newest[*Service])
	recent := map[string]bool{}
	for _, s := range closed {
		if len(recent) >= RECENT_MAX {
			break
		}
		if now-s.Since < RECENT_MS {
			recent[s.ID] = true
		}
	}
	var out []*Service
	for s := range m.Services.Values() {
		if IsOpenService(s.State) || recent[s.ID] {
			out = append(out, s)
		}
	}
	return out
}

func itemRow(m *Model, i *Item, now int64, reasons bool) StatusItem {
	row := StatusItem{ID: i.ID, State: i.State, From: i.From, Kind: i.Kind, Private: i.Private}
	switch {
	case i.State == "starting" && i.Doing != "":
		row.Reason = i.Doing
	case reasons:
		row.Reason = WaitingFor(m, i, now)
	default:
		row.Reason = i.Reason
	}
	progressOf(i, &row)
	return row
}

// HistoryRow is one item as the items op gives it.
type HistoryRow struct {
	StatusItem
	Since int64 `json:"since"`
}

// HistoryQuery is the items op's ask: one item by id, or a page before a point.
type HistoryQuery struct {
	ID     *string
	Before *struct {
		Since int64
		ID    string
	}
}

// HistoryQueryOf reads an items op's ask from its raw JSON fields, taking only what has the right type.
func HistoryQueryOf(raw map[string]any) HistoryQuery {
	var q HistoryQuery
	if id, ok := raw["id"].(string); ok {
		q.ID = &id
	}
	if b, ok := raw["before"].(map[string]any); ok {
		since, sok := b["since"].(float64)
		id, iok := b["id"].(string)
		if sok && iok {
			q.Before = &struct {
				Since int64
				ID    string
			}{int64(since), id}
		}
	}
	return q
}

// History is every item this Mac holds, newest first, a page at a time, or the one asked for by id. next: where
// the next page starts (nil at the end).
func History(m *Model, now int64, q HistoryQuery) ([]HistoryRow, *HistoryRow) {
	row := func(i *Item) HistoryRow { return HistoryRow{itemRow(m, i, now, true), i.Since} }
	out := []HistoryRow{}
	if q.ID != nil {
		if i := m.Items.At(*q.ID); i != nil {
			out = append(out, row(i))
		}
		return out, nil
	}
	var rest []*Item
	for i := range m.Items.Values() {
		if b := q.Before; b == nil || i.Since < b.Since || (i.Since == b.Since && i.ID < b.ID) {
			rest = append(rest, i)
		}
	}
	slices.SortStableFunc(rest, newest[*Item])
	page := rest[:min(len(rest), PAGE_MAX)]
	for _, i := range page {
		out = append(out, row(i))
	}
	if len(rest) > len(page) && len(page) > 0 {
		last := page[len(page)-1]
		return out, &HistoryRow{StatusItem: StatusItem{ID: last.ID}, Since: last.Since}
	}
	return out, nil
}

// progressOf fills in what every Mac is told of an open item's checklist: its open step's name and number, and
// its percentage. A private job's step names and text are its own words: every Mac sees only how far it got.
func progressOf(i *Item, row *StatusItem) {
	p := i.Progress
	if p == nil || !IsActive(i.State) {
		return
	}
	var last *JobStep
	if len(p.Steps) > 0 {
		last = &p.Steps[len(p.Steps)-1]
	}
	doing := last != nil && last.State == "doing"
	more := deref(p.More)
	switch {
	case more != 0 || (i.Private && doing):
		row.N = ptr(int64(len(p.Steps)) + int64(more))
	case doing:
		row.Step, row.N = last.Name, ptr(int64(len(p.Steps)))
	}
	if p.Percent != nil {
		row.Percent = ptr(*p.Percent)
		if p.Text != nil && *p.Text != "" && !i.Private {
			row.Text = *p.Text
		}
	}
}

// ProgressText is an item's progress in words: "step 3, Test", "62%, Frame 248 of 400"; "" when it reports none.
func ProgressText(i *StatusItem) string {
	what := i.Step
	if i.State == "starting" && i.Reason != "" {
		what = i.Reason
	}
	var parts []string
	if i.N != nil {
		if what != "" {
			parts = append(parts, say("item.step-named", "n", *i.N, "what", what))
		} else {
			parts = append(parts, say("item.step", "n", *i.N))
		}
	}
	if i.Percent != nil {
		p := copy.Num(*i.Percent) + "%"
		if i.Text != "" {
			p += ", " + i.Text
		}
		parts = append(parts, p)
	}
	return strings.Join(parts, ", ")
}

// PeerOffers is what a paired Mac offers, in words, from its last read; "" for a Mac too old to say.
func PeerOffers(s *StatusAnswer) string {
	if s == nil || s.Offered == nil {
		return ""
	}
	var words []string
	for _, o := range s.Offered {
		if !has(OFFER_TYPES, o.Type) || !has(OFFER_STATES, o.State) {
			continue
		}
		if o.State == "active" || o.State == "paused" {
			words = append(words, OFFER_NAMES[o.Type])
		} else {
			words = append(words, OFFER_NAMES[o.Type]+" ("+OFFER_WORDS[o.State]+")")
		}
	}
	out := []string{say("offer.offers-none")}
	if len(words) > 0 {
		out[0] = say("offer.offers", "list", strings.Join(words, ", "))
	}
	if s.NoSecrets {
		out = append(out, say("setting.no-secrets"))
	}
	if s.Private {
		out = append(out, say("setting.private"))
	}
	if s.Diagnostics {
		out = append(out, say("offer.shares-diagnostics"))
	}
	return strings.Join(out, "; ")
}

func plural(n int64, one string) string {
	s := strconv.FormatInt(n, 10) + " " + one
	if n != 1 {
		s += "s"
	}
	return s
}

// running is what holds a box's room, in words.
func running(s *StatusAnswer) []string {
	var jobs, host, services int64
	var doing []string
	for i := range s.Items {
		it := &s.Items[i]
		if !IsActive(it.State) {
			continue
		}
		if it.Kind != "host" {
			jobs++
		} else {
			host++
		}
		said := ""
		switch it.State {
		case "starting":
			said = it.Reason
		case "running":
			said = ProgressText(it)
		}
		if said != "" {
			doing = append(doing, it.ID+": "+said)
		}
	}
	for _, v := range s.Services {
		if IsOpenService(v.State) {
			services++
		}
	}
	stopping := s.WarmStopping
	standing := s.Warm - stopping
	var out []string
	if jobs > 0 {
		out = append(out, plural(jobs, say("running.job")))
	}
	if host > 0 {
		out = append(out, plural(host, say("running.host-item")))
	}
	out = append(out, doing...)
	if services > 0 {
		out = append(out, plural(services, say("running.service")))
	}
	if standing != 0 {
		out = append(out, say("running.standing", "vms", plural(standing, say("running.vm"))))
	}
	if stopping != 0 {
		out = append(out, say("running.stopping", "vms", plural(stopping, say("running.vm"))))
	}
	if s.OutsideVms != 0 {
		out = append(out, say("running.outside", "vms", plural(s.OutsideVms, say("running.vm"))))
	}
	return out
}

// bridgeVersion: the pkg an rc.5 Mac waits on.
const bridgeVersion = "4.0.0-rc.6"

func adminOld(s *StatusAnswer) string {
	account := "ACCOUNT"
	if ACCOUNT_NAME.MatchString(s.Account) {
		account = s.Account
	}
	return say("check.admin-old", "version", bridgeVersion, "account", account, "mac", s.Name, "command", say("check.admin-old-command", "version", bridgeVersion, "account", account))
}

// HeadlineOf is rows 5 to 12 of the headline: a box by its own status.
func HeadlineOf(s *StatusAnswer) Headline {
	active := 0
	for _, i := range s.Items {
		if IsActive(i.State) {
			active++
		}
	}
	switch s.Install {
	case "not-installed":
		return Headline{Word: "Setting up", Detail: say("headline.not-set-up"), Action: "Set up"}
	case "setting-up":
		n, of := int64(1), int64(len(SETUP_STEPS)-1)
		if s.Setup != nil {
			n, of = s.Setup.N, s.Setup.Of
		}
		if s.Setup != nil && s.Setup.Waiting != "" {
			return Headline{Word: "Setting up", Detail: say("headline.setup-waiting", "n", n, "of", of, "what", s.Setup.Waiting)}
		}
		return Headline{Word: "Setting up", Detail: say("headline.setup-step", "n", n, "of", of)}
	case "updating":
		h := Headline{Word: "Updating"}
		if s.UpdateTo != "" {
			h.Detail = say("headline.updating", "version", s.UpdateTo)
		}
		return h
	case "removing":
		return Headline{Word: "Removing", Detail: s.Removing}
	}
	if s.Health == "failing" {
		return Headline{Word: "Needs you", Detail: say("headline.failing"), Action: "Report a bug"}
	}
	if s.Health == "needs-you" {
		for _, f := range s.Failing {
			if c, ok := CHECK_INFO[f]; ok && c.NeedsYou && c.Row == "" {
				detail := c.Text
				if f == "job-stuck" {
					detail = stuckText(s.Stuck)
				}
				return Headline{Word: "Needs you", Detail: detail, Action: c.Fix}
			}
		}
		// A check from an older Mac that this version doesn't have.
		for _, f := range s.Failing {
			if _, ok := CHECK_INFO[f]; ok {
				continue
			}
			if f == "admin" {
				return Headline{Word: "Needs you", Detail: adminOld(s), Action: "Install as an admin"}
			}
			return Headline{Word: "Needs you", Detail: say("headline.check-unknown", "mac", s.Name, "id", f), Action: "Update"}
		}
		return Headline{Word: "Needs you", Detail: say("headline.check-failed")}
	}
	if s.Admission == "paused" {
		by := s.PausedBy
		if by == "" {
			by = "undefined"
		}
		parts := []string{say("admission.by", "who", by)}
		h := Headline{Word: "Paused", Since: s.PausedSince}
		if active > 0 {
			parts = append(parts, say("headline.finishing", "n", active))
		} else {
			h.Action = "Resume"
		}
		h.Detail = strings.Join(parts, "; ")
		return h
	}
	if s.Capacity != "idle" {
		parts := running(s)
		for _, k := range s.FullKinds {
			parts = append(parts, say("room.full", "kind", kindName(k)))
		}
		return Headline{Word: "Running", Detail: strings.Join(parts, "; ")}
	}
	return Headline{Word: "Ready", Detail: say("headline.ready")}
}

func kindName(k string) string {
	if w, ok := KIND_WORD[k]; ok {
		return w
	}
	return "undefined"
}

var versionOrder = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$`)

// newer: whether a is a later version than b; ok is false when one doesn't read as a version.
func newer(a, b string) (later, ok bool) {
	x, y := versionOrder.FindStringSubmatch(a), versionOrder.FindStringSubmatch(b)
	if x == nil || y == nil {
		return false, false
	}
	n := func(m []string) []float64 {
		out := make([]float64, 4)
		for i := 1; i <= 3; i++ {
			out[i-1], _ = strconv.ParseFloat(m[i], 64)
		}
		out[3] = math.Inf(1) // a release after its rcs
		if m[4] != "" {
			out[3], _ = strconv.ParseFloat(m[4], 64)
		}
		return out
	}
	p, q := n(x), n(y)
	for i := range p {
		if p[i] != q[i] {
			return p[i] > q[i], true
		}
	}
	return false, true
}

// VersionSkew is another version of taskbox on a paired Mac, said plainly; "" while they run the same one.
func VersionSkew(p *Machine, mine string) string {
	if p.State != "ready" || p.Read == nil {
		return ""
	}
	theirs := p.Read.Status.Version
	if theirs == "" || mine == "" || theirs == mine {
		return ""
	}
	id := "mac.version-other"
	if later, ok := newer(mine, theirs); ok && later {
		id = "mac.version-behind"
	} else if ok {
		id = "mac.version-ahead"
	}
	return say(id, "mac", p.Name, "theirs", theirs, "mine", mine)
}

// PeerHeadline is rows 1 to 4, then the box's own rows from its last read: how this Mac shows a paired Mac.
func PeerHeadline(p *Machine, f *Facts, now int64) *Headline {
	r := Reach(p, f, now)
	if r == "" {
		return nil
	}
	// It said it was quitting: that holds until it answers again.
	if p.Read != nil && p.Read.Status.Stopped {
		return &Headline{Word: "Stopped", Detail: say("mac.stopped", "mac", p.Name), Since: ptr(p.Read.At)}
	}
	since := p.WatchingSince
	var st *StatusAnswer
	if p.Read != nil {
		since, st = p.Read.At, &p.Read.Status
	}
	unlock := say("mac.unlock", "mac", p.Name)
	switch r {
	case "offline":
		if st != nil && st.FileVault {
			id := "mac.offline-disk"
			if st.Sleeps {
				id = "mac.offline-disk-sleeps"
			}
			return &Headline{Word: "Offline", Detail: say(id, "unlock", unlock), Since: ptr(since)}
		}
		id := "mac.off"
		if st != nil && st.Sleeps {
			id = "mac.asleep"
		}
		return &Headline{Word: "Offline", Detail: say(id, "mac", p.Name), Since: ptr(since)}
	case "not-answering":
		// The network lists it online and its address answers, but connects to taskbox's port keep timing out:
		// something between the Macs blocks it.
		if port, ok := f.Network.Blocked[p.ID]; ok {
			return &Headline{Word: "Needs you", Detail: say("mac.port-blocked", "mac", p.Name, "port", strconv.FormatInt(port, 10)), Since: ptr(since)}
		}
		// The line is short enough for the menu: which account to log in as, and where. The whole reason is More.
		who := ""
		disk := false
		if st != nil {
			if ACCOUNT_NAME.MatchString(st.Account) {
				who = say("mac.login-as", "account", st.Account) + " "
			}
			disk = st.FileVault
		}
		if disk {
			return &Headline{Word: "Waiting for login", Detail: say("mac.login-short-disk", "mac", p.Name, "who", who), More: say("mac.login-disk", "unlock", unlock), Since: ptr(since)}
		}
		return &Headline{Word: "Waiting for login", Detail: say("mac.login-short", "mac", p.Name, "who", who), More: say("mac.login", "mac", p.Name), Since: ptr(since)}
	case "version-mismatch":
		if p.Read.Protocol < PROTOCOL {
			return &Headline{Word: "Needs you", Detail: say("mac.older", "mac", p.Name), Action: "Update"}
		}
		return &Headline{Word: "Needs you", Detail: say("mac.newer", "mac", p.Name), Action: "Update", Here: true}
	}
	if p.Read == nil {
		return &Headline{Word: "Offline", Detail: say("mac.no-answer"), Grey: true, AsOf: ptr(p.WatchingSince)}
	}
	h := HeadlineOf(&p.Read.Status)
	if r == "stale" {
		h.Grey, h.AsOf = true, ptr(p.Read.At)
	}
	return &h
}

type Alarm struct {
	Kind  string `json:"kind"`
	Text  string `json:"text"`
	Peer  string `json:"peer,omitempty"`
	ID    string `json:"id,omitempty"`
	Since *int64 `json:"since,omitempty"`
}

type NeedsYou struct {
	Mac    string `json:"mac"`
	Text   string `json:"text"`
	Action string `json:"action"`
	ID     string `json:"id,omitempty"`
}

type OfferedRow struct {
	OfferRow
	Name string `json:"name"`
	Word string `json:"word"`
}

type PeerView struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Calls       string    `json:"calls,omitempty"`
	Reach       string    `json:"reach,omitempty"`
	Headline    *Headline `json:"headline,omitempty"`
	LostContact []string  `json:"lostContact"`
	Offers      string    `json:"offers,omitempty"`
	Skew        string    `json:"skew,omitempty"`
}

type View struct {
	Self     Headline     `json:"self"`
	Offered  []OfferedRow `json:"offered"`
	Peers    []PeerView   `json:"peers"`
	NeedsYou []NeedsYou   `json:"needsYou"`
	Alarms   []Alarm      `json:"alarms"`
	Banner   string       `json:"banner,omitempty"`
}

// LostContact is the items this Mac sent that a peer held at its last read and that are still open, once that
// read is 3 min old in time this Mac was awake and on the tailnet.
func LostContact(p *Machine, f *Facts, now int64, me string) []string {
	out := []string{}
	if p.State != "ready" || p.Read == nil || f.Cut != nil || !f.Network.SelfOnline || AwakeSince(f, lastSign(p), now) < LOST_MS {
		return out
	}
	for _, i := range p.Read.Status.Items {
		if i.From == me && !IsFinal(i.State) {
			out = append(out, i.ID)
		}
	}
	return out
}

// ViewOf is everything this Mac shows: its headline, its offers, its peers, what needs a person, the alarms.
func ViewOf(m *Model, now int64) View {
	mine := status(m, now, true)
	v := View{Self: HeadlineOf(&mine), Offered: []OfferedRow{}, Peers: []PeerView{}, NeedsYou: []NeedsYou{}, Alarms: []Alarm{}}
	for p := range m.Machines.Values() {
		pv := PeerView{ID: p.ID, Name: p.Name, Reach: Reach(p, &m.Facts, now), Headline: PeerHeadline(p, &m.Facts, now), LostContact: LostContact(p, &m.Facts, now, m.Self.ID), Skew: VersionSkew(p, m.Install.Version)}
		if p.State == "ready" && p.Read != nil {
			pv.Offers = PeerOffers(&p.Read.Status)
			if calls := p.Read.Status.Name; calls != "" && calls != p.Name {
				pv.Calls = jsSlice(calls, 64)
			}
		}
		v.Peers = append(v.Peers, pv)
	}
	if v.Self.Word == "Needs you" {
		v.NeedsYou = append(v.NeedsYou, NeedsYou{Mac: m.Self.Name, Text: v.Self.Detail, Action: v.Self.Action})
	}
	if m.Install.State == "setting-up" {
		for i, s := range SETUP_STEPS {
			if st := m.Install.Setup[i]; st.State == "waiting-on-you" || st.State == "failed" {
				text := s
				if st.Detail != nil {
					text = *st.Detail
				}
				v.NeedsYou = append(v.NeedsYou, NeedsYou{Mac: m.Self.Name, Text: text, Action: s})
			}
		}
	}
	if m.Install.State != "not-installed" {
		for _, r := range OfferRows(m) {
			v.Offered = append(v.Offered, OfferedRow{r, OFFER_NAMES[r.Type], OFFER_WORDS[r.State]})
		}
	}
	for _, r := range v.Offered {
		if r.NeedsYou {
			v.NeedsYou = append(v.NeedsYou, NeedsYou{Mac: m.Self.Name, Text: r.Name + ": " + r.Detail, Action: r.Action})
		}
	}
	for _, p := range v.Peers {
		// A paired Mac on a newer taskbox: its Update is this Mac's, so it is asked here.
		if h := p.Headline; h != nil && h.Word == "Needs you" {
			mac := p.Name
			if h.Here {
				mac = m.Self.Name
			}
			v.NeedsYou = append(v.NeedsYou, NeedsYou{Mac: mac, Text: h.Detail, Action: h.Action})
		}
		machine := m.Machines.At(p.ID)
		if machine.State == "ready" && machine.Handover == "lost" {
			v.NeedsYou = append(v.NeedsYou, NeedsYou{Mac: p.Name, Text: say("mac.handover-lost", "mac", p.Name)})
		}
		// One alarm per paired Mac, however many of this Mac's jobs it held.
		if lost := p.LostContact; len(lost) > 0 {
			a := Alarm{Kind: "lost-contact", Peer: p.Name, Text: say("item.lost-contact-many", "n", len(lost), "mac", p.Name)}
			if len(lost) == 1 {
				a.Text = say("item.lost-contact", "id", lost[0], "mac", p.Name)
			}
			if machine.Read != nil {
				a.Since = ptr(machine.Read.At)
			}
			v.Alarms = append(v.Alarms, a)
		}
	}
	// Invariant 2 across the network: one id open on two boxes is never guessed away, only shown.
	var order []string
	holders := map[string][]string{}
	hold := func(id, mac string) {
		if _, ok := holders[id]; !ok {
			order = append(order, id)
		}
		holders[id] = append(holders[id], mac)
	}
	for i := range m.Items.Values() {
		if !IsFinal(i.State) {
			hold(i.ID, m.Self.Name)
		}
	}
	for p := range m.Machines.Values() {
		if p.State == "ready" && p.Read != nil {
			for _, i := range p.Read.Status.Items {
				if !IsFinal(i.State) {
					hold(i.ID, p.Name)
				}
			}
		}
	}
	for _, id := range order {
		if macs := holders[id]; len(macs) > 1 {
			v.Alarms = append(v.Alarms, Alarm{Kind: "may-run-twice", ID: id, Text: say("item.may-run-twice", "id", id, "macs", strings.Join(macs, " and "))})
		}
	}
	if mine.Health == "failing" {
		v.Alarms = append(v.Alarms, Alarm{Kind: "failing", Text: say("alarm.failing")})
	}
	// This Mac's own outage, said as its own.
	cut := ""
	if m.Facts.Cut != nil {
		cut = m.Facts.Cut.Why
	} else if !m.Facts.Network.SelfOnline {
		for p := range m.Machines.Values() {
			if p.State == "ready" {
				cut = "signed-out"
				break
			}
		}
	}
	if cut != "" {
		v.Banner = say("alarm.offline")
		if cut == "no-network" {
			v.Banner = say("alarm.no-network")
		}
		v.Alarms = append(v.Alarms, Alarm{Kind: "this-mac-offline", Text: v.Banner})
	}
	return v
}

// PairingGrant is what pairing with peer lets it do here, from this Mac's offers.
func PairingGrant(vm, host bool, peer string) string {
	v, h := say("setting.vm"), say("setting.host")
	work := ""
	switch {
	case vm && host:
		work = say("words.and", "all", v, "last", h)
	case vm:
		work = v
	case host:
		work = h
	}
	can := say("pair.grant-none")
	if work != "" && host {
		can = say("pair.grant-whole", "work", work)
	} else if work != "" {
		can = say("pair.grant-work", "work", work)
	}
	return say("pair.grant", "mac", peer, "can", can)
}

// Spaced is a pairing's six digits as "123 456".
func Spaced(code string) string {
	if len(code) == 6 {
		return code[:3] + " " + code[3:]
	}
	return code
}

// UnpairEnds is what unpairing ends (P4).
func UnpairEnds(peer string) string { return say("pair.unpair-ends", "mac", peer) }

// QUIT_SAYS is what Quit says it does.
var QUIT_SAYS = say("quit.says")

// QuitEnds is what stopping taskbox on this Mac ends or holds up, one line each; empty when nothing runs.
func QuitEnds(m *Model) []string {
	me := m.Self.ID
	from := func(f string) string {
		if f == me {
			return say("quit.from-here")
		}
		return say("quit.from", "mac", nameOf(m, f))
	}
	out := []string{}
	queued := 0
	for i := range m.Items.Values() {
		switch i.State {
		case "starting", "running":
			id := "quit.job"
			if i.WholeMac {
				id = "quit.whole-mac"
			} else if i.Shape == "workspace" {
				id = "quit.workspace"
			}
			out = append(out, say("quit.cancels", "what", say(id, "id", i.ID, "from", from(i.From))))
		case "waiting":
			queued++
		}
	}
	for s := range m.Services.Values() {
		if IsOpenService(s.State) && s.State != "closing" {
			if s.URL != "" {
				out = append(out, say("quit.closes-url", "id", s.ID, "url", s.URL))
			} else {
				out = append(out, say("quit.closes", "id", s.ID))
			}
		}
	}
	if queued == 1 {
		out = append(out, say("quit.holds-one"))
	} else if queued > 1 {
		out = append(out, say("quit.holds", "n", queued))
	}
	for p := range m.Machines.Values() {
		if p.Read == nil {
			continue
		}
		for _, i := range p.Read.Status.Items {
			if i.From == me && !IsFinal(i.State) {
				out = append(out, say("quit.leaves", "id", i.ID, "mac", p.Name))
			}
		}
	}
	if m.Install.State == "setting-up" {
		out = append(out, say("quit.setup"))
	}
	return out
}

// ProgressOf is an open item's progress as every Mac is told it (the view's items row and the status answer's).
func ProgressOf(i *Item) StatusItem {
	var row StatusItem
	progressOf(i, &row)
	return row
}
