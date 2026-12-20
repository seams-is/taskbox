package engine

import (
	"net/url"
	"slices"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
)

var say = copy.Say

// The computed dimensions, Capacity and Health, worked out fresh from the model each turn and never stored.
var CAPACITY_TRANSITIONS = []Transition{
	{"C1", "idle", "busy", "an item or warm VM starts, or a VM outside taskbox appears"},
	{"C2", "busy", "idle", "the last one ends"},
	{"C3", "busy", "full", "room runs out"},
	{"C4", "full", "busy", "something ends, or the budget grows"},
	{"C5", "idle", "full", "whole-Mac work starts"},
	{"C6", "full", "idle", "the only holder ends"},
}

var HEALTH_TRANSITIONS = []Transition{
	{"H1", "ok", "needs-you", "a blocking check fails"},
	{"H2", "needs-you", "ok", "it passes again"},
	{"H3", "ok", "failing", "heartbeat past deadline plus grace, or restart loop"},
	{"H4", "failing", "ok", "heartbeat resumes"},
	{"H5", "needs-you", "failing", "as H3"},
	{"H6", "failing", "needs-you", "heartbeat resumes, a check still fails"},
}

// Work is what canStart, room and place judge of a piece of work.
type Work struct {
	Kind     string
	MemoryGB float64
	Github   bool
	WholeMac bool
}

func (i *Item) work() Work { return Work{i.Kind, i.MemoryGB, i.Github, i.WholeMac} }

func kindIx(kind string) int { return slices.Index(WORK_KINDS, kind) }

func offeredKinds(o Offers) []string {
	var out []string
	if o.Vm || o.Github {
		out = append(out, "macos", "linux")
	}
	if o.Host {
		out = append(out, "host")
	}
	return out
}

// Lowered is one safety setting a change lowers: an offer, No secrets, Private or diagnostics turned on or off,
// or a cap raised (What "cap", Kind and N).
type Lowered struct {
	What string
	To   string
	Kind string
	N    float64
}

func lowered(s *Settings, o *Offers, caps *CapsIn) []Lowered {
	var out []Lowered
	for _, t := range OFFER_TYPES {
		if o.of(t) && !s.Offers.of(t) {
			out = append(out, Lowered{What: t, To: "on"})
		}
	}
	if s.Offers.NoSecrets && !o.NoSecrets {
		out = append(out, Lowered{What: "noSecrets", To: "off"})
	}
	if s.Offers.Private && !o.Private {
		out = append(out, Lowered{What: "private", To: "off"})
	}
	if o.Diagnostics && !s.Offers.Diagnostics {
		out = append(out, Lowered{What: "diagnostics", To: "on"})
	}
	if caps != nil {
		for _, k := range WORK_KINDS {
			if c := caps.of(k); c != nil && *c > float64(s.Caps.Of(k)) {
				out = append(out, Lowered{What: "cap", Kind: k, N: *c})
			}
		}
	}
	return out
}

func settingName(l Lowered) string {
	switch l.What {
	case "vm":
		return say("setting.vm")
	case "host":
		return say("setting.host")
	case "github":
		return say("setting.github")
	case "noSecrets":
		return say("setting.no-secrets")
	case "private":
		return say("setting.private")
	case "diagnostics":
		return say("setting.diagnostics")
	}
	switch l.Kind {
	case "host":
		return say("setting.cap-host")
	case "macos":
		return say("setting.cap-macos")
	}
	return say("setting.cap-linux")
}

func listed(xs []string) string {
	if len(xs) < 2 {
		if len(xs) == 0 {
			return ""
		}
		return xs[0]
	}
	return say("words.and", "all", strings.Join(xs[:len(xs)-1], ", "), "last", xs[len(xs)-1])
}

func loweredText(mac string, low []Lowered) string {
	var on, off, changes []string
	for _, l := range low {
		switch l.To {
		case "on":
			on = append(on, settingName(l))
		case "off":
			off = append(off, settingName(l))
		}
	}
	if len(on) > 0 {
		changes = append(changes, say("setting.turn-on", "what", listed(on)))
	}
	if len(off) > 0 {
		changes = append(changes, say("setting.turn-off", "what", listed(off)))
	}
	for _, l := range low {
		if l.What == "cap" {
			changes = append(changes, say("setting.raise", "what", settingName(l), "n", l.N))
		}
	}
	c := listed(changes)
	if c != "" {
		c = strings.ToUpper(c[:1]) + c[1:]
	}
	return say("setting.needs-person", "changes", c, "mac", mac)
}

const EXPORT_URL_MAX = 2048

// ExportProblem is exportProblem, for the CLI, which checks an endpoint before it sends it.
func ExportProblem(endpoint string) string { return exportProblem(endpoint) }

// StuckText is what check job-stuck says of the jobs it names, for the CLI.
func StuckText(ids []string) string { return stuckText(ids) }

// exportProblem is why an OTLP endpoint isn't one taskbox sends to, or "": an http or https base URL only, with no
// name, password, query or fragment.
func exportProblem(endpoint string) string {
	bad := say("export.bad-url", "url", jsSlice(endpoint, 200))
	u, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || u.Host == "" {
		return bad
	}
	if s := strings.ToLower(u.Scheme); (s != "http" && s != "https") || utf16Len(endpoint) > EXPORT_URL_MAX {
		return bad
	}
	if u.User != nil {
		if p, _ := u.User.Password(); u.User.Username() != "" || p != "" {
			return say("export.userinfo")
		}
	}
	if u.RawQuery != "" || u.Fragment != "" || strings.ContainsAny(endpoint, "?#") {
		return say("export.query")
	}
	return ""
}

// Load is what runs now: taskbox's items, services and warm VMs by what they declared, and every VM process
// taskbox doesn't own by what the host reports.
type Load struct {
	MacosVms int64
	MemoryGB float64
	WholeMac bool
	PerKind  [3]int64
	Outside  []VM
}

func (l *Load) of(kind string) int64 {
	if i := kindIx(kind); i >= 0 {
		return l.PerKind[i]
	}
	return 0
}

func load(m *Model) Load {
	var l Load
	var mi, ms, mw, mo float64
	ours := map[string]bool{}
	for i := range m.Items.Values() {
		if IsActive(i.State) {
			if i.VM != "" {
				ours[i.VM] = true
			}
			if k := kindIx(i.Kind); k >= 0 {
				l.PerKind[k]++
			}
			mi += i.MemoryGB
			l.WholeMac = l.WholeMac || i.WholeMac
		}
	}
	for s := range m.Services.Values() {
		if IsOpenService(s.State) {
			if s.VM != "" {
				ours[s.VM] = true
			}
			l.PerKind[1]++
			ms += s.MemoryGB
		}
	}
	for w := range m.Warm.Values() {
		if w.VM != "" {
			ours[w.VM] = true
		}
		if k := kindIx(w.Kind); k >= 0 {
			l.PerKind[k]++
		}
		mw += w.MemoryGB
	}
	l.MacosVms = l.PerKind[0]
	for _, v := range m.Facts.VMs {
		if !ours[v.Name] {
			l.Outside = append(l.Outside, v)
			mo += v.MemoryGB
			if v.OS == "macos" {
				l.MacosVms++
			}
		}
	}
	l.MemoryGB = mi + ms + mw + mo
	return l
}

// KIND_WORD is each kind of work in a word, as "macOS full" says it.
var KIND_WORD = map[string]string{"macos": "macOS", "linux": "Linux", "host": "host"}

// room is "" when there is room for one more, else why not.
func room(m *Model, need Work, l *Load) string {
	if l == nil {
		x := load(m)
		l = &x
	}
	if l.WholeMac {
		return say("room.whole-mac")
	}
	if need.WholeMac && (l.PerKind[0] > 0 || l.PerKind[1] > 0 || l.PerKind[2] > 0) {
		return say("room.alone")
	}
	if need.Kind == "macos" && l.MacosVms >= MACOS_VM_LIMIT {
		return say("room.full", "kind", KIND_WORD["macos"])
	}
	if l.MemoryGB+need.MemoryGB > vmBudgetGB(m.Facts.RamGB) {
		return say("room.memory-full")
	}
	// A kind taskbox doesn't know has no cap to be over, as undefined >= undefined is false.
	if kindIx(need.Kind) >= 0 && l.of(need.Kind) >= m.Settings.Caps.Of(need.Kind) {
		return say("room.full", "kind", KIND_WORD[need.Kind])
	}
	return ""
}

func capacityOf(m *Model, kind string, l *Load) string {
	if room(m, Work{Kind: kind}, l) != "" {
		return "full"
	}
	var outside int64
	if kind != "host" {
		for _, v := range l.Outside {
			if v.OS == kind {
				outside++
			}
		}
	}
	if l.of(kind)+outside > 0 {
		return "busy"
	}
	return "idle"
}

// Capacity is the box's capacity: Full only when no offered kind has room.
func Capacity(m *Model) (string, []string) {
	l := load(m)
	kinds := offeredKinds(m.Settings.Offers)
	full := []string{}
	for _, k := range kinds {
		if capacityOf(m, k, &l) == "full" {
			full = append(full, k)
		}
	}
	holders := l.PerKind[0] > 0 || l.PerKind[1] > 0 || l.PerKind[2] > 0 || len(l.Outside) > 0
	if l.WholeMac || (len(kinds) > 0 && len(full) == len(kinds)) {
		return "full", full
	}
	if holders {
		return "busy", full
	}
	return "idle", full
}

// CheckInfo is what a failing check blocks, its fix, whether it needs a person, its words, and the offer state
// it puts a service in when it is that service's own check.
type CheckInfo struct {
	Blocks   string
	Fix      string
	NeedsYou bool
	Text     string
	Row      string
}

var CHECK_INFO = map[string]CheckInfo{
	"tailscale":       {"reach", "Open Tailscale", true, say("check.tailscale"), ""},
	"github":          {"github", "Reconnect GitHub", true, say("check.github"), "error"},
	"softnet":         {"vm", "Open installer", true, say("check.softnet"), "waiting-for-setup"},
	"disk":            {"vm", "Free space", true, say("check.disk"), "waiting-for-setup"},
	"disk-hard":       {"all", "Free space", true, say("check.disk-hard"), ""},
	"memory":          {"all", "", false, say("check.memory"), ""},
	"macos":           {"vm", "Open Software Update", true, say("check.macos"), "waiting-for-setup"},
	"clock":           {"signed", "Open Date & Time", true, say("check.clock"), ""},
	"person-key":      {"none", say("app.accept-key"), true, say("check.person-key"), ""},
	"person-handover": {"none", say("app.hand-over-key"), true, say("check.person-handover"), ""},
	"taskbox-memory":  {"none", "", true, say("check.taskbox-memory", "issues", ISSUES), ""},
	"app-memory":      {"none", "", true, say("check.app-memory", "issues", ISSUES), ""},
	"job-stuck":       {"none", "", true, say("check.job-stuck"), ""},
	"tls-key":         {"none", say("app.new-tls-key"), true, say("check.tls-key"), ""},
	"host-helper":     {"host", "Allow in Login Items", true, say("check.host-helper"), "waiting-for-setup"},
	"host-start":      {"host", "Reinstall Taskbox", true, say("check.host-start"), "error"},
	"host-account":    {"host", "", true, say("check.host-account"), "error"},
}

func blocksItem(b string, w Work) bool {
	return b == "all" || (b == "vm" && w.Kind != "host") || (b == "host" && w.Kind == "host" && !w.WholeMac) || (b == "github" && w.Github)
}

// blockedBy is the first failing check that stops this work, or "".
func blockedBy(m *Model, w Work) string {
	for _, c := range m.Facts.Failing {
		if blocksItem(CHECK_INFO[c].Blocks, w) {
			return c
		}
	}
	return ""
}

func needsOf(kind string, github bool) []string {
	var out []string
	if kind != "host" {
		out = append(out, "tools")
	}
	if github {
		out = append(out, "github")
	}
	return out
}

func unmet(m *Model, w Work) string {
	for _, n := range needsOf(w.Kind, w.Github) {
		if m.Settings.Needs.Of(n).State != "done" {
			return n
		}
	}
	return ""
}

func needText(m *Model, n string) string {
	if d := m.Settings.Needs.Of(n).Detail; d != nil {
		return *d
	}
	return NEED_INFO[n].text
}

var (
	OFFER_NAMES = map[string]string{"vm": say("offer.vm"), "host": say("offer.host"), "github": say("offer.github")}
	OFFER_WORDS = map[string]string{"waiting-for-setup": say("offer.waiting-for-setup"), "active": say("offer.active"), "error": say("offer.error"), "paused": say("offer.paused")}
	NEED_INFO   = map[string]struct{ text, action string }{"tools": {say("need.tools"), ""}, "github": {say("need.github"), "Connect GitHub"}}
	offerWork   = map[string]Work{"vm": {Kind: "linux"}, "host": {Kind: "host"}, "github": {Kind: "linux", Github: true}}
)

// OfferRow is one service this Mac offers, in its state.
type OfferRow struct {
	Type     string `json:"type"`
	State    string `json:"state"`
	Detail   string `json:"detail"`
	Action   string `json:"action"`
	Since    *int64 `json:"since,omitempty"`
	Checked  *int64 `json:"checked,omitempty"`
	NeedsYou bool   `json:"needsYou"`
}

// OfferRows is each service this Mac offers, in one of four states.
func OfferRows(m *Model) []OfferRow {
	out := []OfferRow{}
	for _, t := range OFFER_TYPES {
		if m.Settings.Offers.of(t) {
			out = append(out, offerRow(m, t))
		}
	}
	return out
}

func offerRow(m *Model, t string) OfferRow {
	work := offerWork[t]
	if m.Admission.State == "paused" {
		return OfferRow{Type: t, State: "paused", Detail: say("admission.by", "who", nameOf(m, m.Admission.By)), Since: ptr(m.Admission.Since)}
	}
	check := ""
	for _, c := range m.Facts.Failing {
		if i := CHECK_INFO[c]; i.NeedsYou && blocksItem(i.Blocks, work) {
			check = c
			break
		}
	}
	info, isCheck := CHECK_INFO[check]
	isCheck = isCheck && check != ""
	if isCheck && info.Fix == "Open installer" && m.Facts.Restarting {
		return OfferRow{Type: t, State: "waiting-for-setup", Detail: say("offer.installed-restarting")}
	}
	if isCheck && info.Row == "" {
		return OfferRow{Type: t, State: "error", Detail: say("offer.needs-you")}
	}
	onVM := t == "github" && m.Settings.Offers.Vm
	if isCheck && onVM && info.Blocks == "vm" {
		return OfferRow{Type: t, State: "waiting-for-setup", Detail: say("offer.waiting-vm")}
	}
	if isCheck && info.Row != "" {
		return OfferRow{Type: t, State: info.Row, Detail: checkText(m, check), Action: info.Fix, NeedsYou: true}
	}
	var open []string
	for _, n := range needsOf(work.Kind, work.Github) {
		if m.Settings.Needs.Of(n).State != "done" {
			open = append(open, n)
		}
	}
	need := ""
	for _, n := range open {
		if has(CONNECTING, m.Settings.Needs.Of(n).State) {
			need = n
			break
		}
	}
	if need == "" {
		for _, n := range open {
			if s := m.Settings.Needs.Of(n).State; s == "failed" || s == "waiting-on-you" {
				need = n
				break
			}
		}
	}
	if need == "" && len(open) > 0 {
		need = open[0]
	}
	gh := &m.Settings.Needs.Github
	judged := !has(CONNECTING, gh.State) && !gh.ConnectFailed
	var checked *int64
	if t == "github" && judged && gh.At != nil && (need == "" || need == "github") {
		checked = ptr(*gh.At)
	}
	if need == "" {
		detail := ""
		if t == "github" && gh.Detail != nil {
			detail = *gh.Detail
		}
		return OfferRow{Type: t, State: "active", Detail: detail, Checked: checked}
	}
	if need == "tools" && onVM {
		return OfferRow{Type: t, State: "waiting-for-setup", Detail: say("offer.waiting-vm")}
	}
	n := m.Settings.Needs.Of(need)
	connecting := has(CONNECTING, n.State)
	action := NEED_INFO[need].action
	if (n.State == "failed" && !n.ConnectFailed) || connecting {
		action = ""
	}
	state := "waiting-for-setup"
	if n.State == "failed" {
		state = "error"
	}
	return OfferRow{Type: t, State: state, Detail: needText(m, need), Action: action, NeedsYou: n.State == "waiting-on-you" || n.State == "waiting-for-browser" || n.ConnectFailed, Checked: checked}
}

// checkText is a check's words, with this Mac's numbers where it has them.
func checkText(m *Model, c string) string {
	if c == "job-stuck" {
		return stuckText(m.Facts.Stuck)
	}
	if d := m.Facts.Disk; c == "disk" && d != nil {
		return say("check.disk-free", "need", d.Need, "free", d.Free)
	}
	return CHECK_INFO[c].Text
}

func stuckText(ids []string) string {
	if len(ids) == 0 || ids[0] == "" {
		return CHECK_INFO["job-stuck"].Text
	}
	if len(ids) > 1 {
		return say("check.job-stuck-more", "id", ids[0], "n", len(ids)-1)
	}
	return say("check.job-stuck-named", "id", ids[0])
}

func failingNow(m *Model, now int64) bool {
	b, r := m.Facts.Beat, m.Facts.Restarts
	return (b != nil && now > b.Until+BEAT_GRACE_MS) || (r != nil && r.Count >= RESTARTS_TO_REPORT && now-r.Since <= RESTARTS_WINDOW_MS)
}

// Health is ok, needs-you or failing.
func Health(m *Model, now int64) string {
	if failingNow(m, now) {
		return "failing"
	}
	for _, c := range m.Facts.Failing {
		if i := CHECK_INFO[c]; i.NeedsYou && i.Row == "" {
			return "needs-you"
		}
	}
	return "ok"
}

// ComputedTransition is the declared transition behind a change of a computed dimension, or "".
func ComputedTransition(dim, from, to string) string {
	t := HEALTH_TRANSITIONS
	if dim == "capacity" {
		t = CAPACITY_TRANSITIONS
	}
	for _, r := range t {
		if r.From == from && r.To == to {
			return r.ID
		}
	}
	return ""
}

var reasons = map[string]string{
	"interrupted":   "reason.interrupted",
	"timed-out":     "reason.timed-out",
	"prestart":      "reason.prestart",
	"disk":          "reason.disk",
	"memory":        "reason.memory",
	"lost: vm":      "reason.lost-vm",
	"lost: runner":  "reason.lost-runner",
	"lost: process": "reason.lost-process",
	"lost: server":  "reason.lost-server",
	"lost: tunnel":  "reason.lost-tunnel",
}

// ReasonText is a final reason taskbox gave as a word, in a sentence with what to do.
func ReasonText(reason, mac, on string) string {
	parts := strings.Split(reason, "; ")
	id, ok := reasons[parts[0]]
	if !ok {
		return reason
	}
	if on != "" {
		on = " " + on
	}
	parts[0] = say(id, "mac", mac, "on", on)
	return strings.Join(parts, "; ")
}

// Place is where work with no machine named goes, and what keeps it from starting here ("" if nothing).
func Place(m *Model, w Work, now int64) (string, string) {
	why := canStart(m, w, now)
	if why == "" {
		return m.Self.ID, ""
	}
	t := "vm"
	if w.Kind == "host" {
		t = "host"
	} else if w.Github {
		t = "github"
	}
	var open []*Machine
	for p := range m.Machines.Values() {
		if p.Read == nil {
			continue
		}
		s := &p.Read.Status
		if Reach(p, &m.Facts, now) != "fresh" || s.Install != "installed" || s.Admission != "open" || s.Capacity == "full" || has(s.FullKinds, w.Kind) {
			continue
		}
		if slices.ContainsFunc(s.Offered, func(o OfferStateRow) bool { return o.Type == t && o.State == "active" }) {
			open = append(open, p)
		}
	}
	rank := func(s string) int {
		if s == "idle" {
			return 0
		}
		return 1
	}
	slices.SortStableFunc(open, func(a, b *Machine) int {
		if d := rank(a.Read.Status.Capacity) - rank(b.Read.Status.Capacity); d != 0 {
			return d
		}
		if a.ID < b.ID {
			return -1
		}
		return 1
	})
	if len(open) > 0 {
		return open[0].ID, why
	}
	return m.Self.ID, why
}

// utf16Len is a string's length as JavaScript counts it.
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// jsSlice is s.slice(0, n) as JavaScript counts: at most n UTF-16 units (a pair it would split is dropped whole).
func jsSlice(s string, n int) string {
	k := 0
	for i, r := range s {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if k+w > n {
			return s[:i]
		}
		k += w
	}
	return s
}
