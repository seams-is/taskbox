package cli

import (
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The lines the CLI prints, ported from main.ts and the shell files it takes them from (machines.ts, diagnose.ts,
// about.ts, plain.ts): the same words, in the same places.

func decodeInto(raw json.RawMessage, v any) bool { return json.Unmarshal(raw, v) == nil }

var colour = regexp.MustCompile("\x1b\\[[0-9;:]*m")

// Plain is text from a job or another Mac made safe to show (plain.ts): colour codes dropped, and every other
// control character, bidi override and zero-width character written out as \uXXXX. Tabs and newlines stay.
func Plain(t string) string {
	t = colour.ReplaceAllString(t, "")
	var b strings.Builder
	for _, r := range t {
		if unsafe(r) {
			fmt.Fprintf(&b, "\\u%04x", r)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func unsafe(r rune) bool {
	switch {
	case r <= 0x08, r >= 0x0b && r <= 0x1f, r >= 0x7f && r <= 0x9f, r == 0x061c, r >= 0x200b && r <= 0x200f,
		r >= 0x2028 && r <= 0x202e, r >= 0x2060 && r <= 0x2069, r == 0xfeff:
		return true
	}
	return false
}

// hhmm is a time as the local clock shows it: 14:05.
func hhmm(t float64) string { return time.UnixMilli(int64(t)).Local().Format("15:04") }

// iso is new Date(t).toISOString().
func iso(t float64) string { return time.UnixMilli(int64(t)).UTC().Format("2006-01-02T15:04:05.000Z") }

// when is a time as about says it: 2026-12-20 14:05 (UTC).
func when(t float64) string { return strings.Replace(iso(t), "T", " ", 1)[:16] }

func ptrSet(p *int64) bool { return p != nil && *p != 0 }

// line is a Mac's headline: "mac-b          Running: 2 jobs, since 14:05  [taskbox connect github]".
func line(name string, h *engine.Headline, now int64, width int) string {
	if h == nil {
		return js.PadEnd(name, width) + " " + say("cli.status.not-paired")
	}
	asOf := ""
	if h.Grey && ptrSet(h.AsOf) {
		asOf = say("cli.status.as-of", "secs", math.Max(0, js.Round(float64(now-*h.AsOf)/1000)))
	}
	var parts []string
	if h.Detail != "" {
		parts = append(parts, h.Detail)
	}
	if ptrSet(h.Since) {
		parts = append(parts, say("cli.status.since", "time", hhmm(float64(*h.Since))))
	}
	if asOf != "" {
		parts = append(parts, asOf)
	}
	s := js.PadEnd(name, width) + " " + h.Word
	if len(parts) > 0 {
		s += ": " + strings.Join(parts, ", ")
	}
	if h.Action != "" {
		s += "  [" + h.Action + "]"
	}
	return s
}

// offeredLine is a service this Mac offers, in its state: "  GitHub jobs: Waiting for setup, GitHub isn't
// connected yet  [taskbox connect github]".
func offeredLine(r engine.OfferedRow, w where) string {
	parts := []string{}
	for _, p := range []string{r.Word, r.Detail} {
		if p != "" {
			parts = append(parts, p)
		}
	}
	if r.Checked != nil {
		parts = append(parts, say("cli.status.checked", "time", hhmm(float64(*r.Checked))))
	}
	s := "  " + r.Name + ": " + strings.Join(parts, ", ")
	if r.Action != "" {
		s += "  [" + commandFor(r.Action, w) + "]"
	}
	return s
}

type stepRow struct {
	Step   string `json:"step"`
	State  string `json:"state"`
	Detail string `json:"detail"`
}

type pairRow struct {
	Peer   string  `json:"peer"`
	Name   *string `json:"name"`
	Code   string  `json:"code"`
	Grants string  `json:"grants"`
}

func (p pairRow) who() string {
	if p.Name != nil {
		return *p.Name
	}
	return p.Peer
}

// updateSaid is what Taskbox said of its last update check (about.ts UpdateSaid).
type updateSaid struct {
	At      float64 `json:"at"`
	State   string  `json:"state"`
	Version string  `json:"version"`
	Why     string  `json:"why"`
	Waits   bool    `json:"waits"`
}

// updateSaidText is the last check, in words, at time.
func updateSaidText(u updateSaid, t string) string {
	or := func(s string) string {
		if s != "" {
			return s
		}
		return say("about.unread")
	}
	switch u.State {
	case "failed":
		return say("update.said-failed", "time", t, "why", or(u.Why))
	case "found":
		if u.Waits {
			return say("update.said-ready", "time", t, "version", or(u.Version))
		}
		return say("update.said-found", "time", t, "version", or(u.Version))
	case "up-to-date":
		return say("update.said-newest", "time", t)
	}
	return say("update.said-checked", "time", t)
}

// show is status's lines: this Mac, its services, each paired Mac, setup's steps, pairings, what needs a person,
// and alarms; only: one Mac's lines.
func show(v Reply, now int64, only string, w where) []string {
	view := viewOf(v)
	name, _ := v.Str("name")
	var out []string
	if view.Banner != "" {
		out = append(out, view.Banner)
	}
	width := js.Len(name)
	for _, p := range view.Peers {
		width = max(width, js.Len(p.Name))
	}
	width += 2
	if only == "" || only == name {
		self := view.Self
		out = append(out, line(name, &self, now, width))
		if self.More != "" {
			out = append(out, "  "+self.More)
		}
		for _, r := range view.Offered {
			out = append(out, offeredLine(r, w))
		}
	}
	var failed updateSaid
	if v.Decode("updateFailed", &failed) && v.Truthy("updateFailed") && (only == "" || only == name) {
		out = append(out, "  "+say("cli.status.update-failed", "said", updateSaidText(failed, hhmm(failed.At))))
	}
	for _, p := range view.Peers {
		if only != "" && only != p.Name {
			continue
		}
		out = append(out, line(p.Name, p.Headline, now, width))
		if p.Headline != nil && p.Headline.More != "" {
			out = append(out, "  "+p.Headline.More)
		}
		if p.Calls != "" {
			out = append(out, "  "+say("cli.mac-calls", "name", p.Calls))
		}
		if p.Offers != "" {
			out = append(out, "  "+p.Offers)
		}
		if p.Skew != "" {
			out = append(out, "  "+p.Skew)
		}
	}
	var steps []stepRow
	v.Decode("steps", &steps)
	for _, s := range steps {
		st := js.PadEnd(s.State, 14)
		if s.State == "done" {
			st = "done"
		}
		l := "  " + st + " " + s.Step
		if s.Detail != "" {
			l += ": " + s.Detail
		}
		out = append(out, l)
	}
	var pairing []pairRow
	v.Decode("pairing", &pairing)
	for _, p := range pairing {
		out = append(out, pairingLine(p.who(), p.Code, p.Grants))
	}
	for _, n := range view.NeedsYou {
		if only == "" || only == n.Mac {
			action := ""
			if n.Action != "" {
				action = " [" + commandFor(n.Action, w) + "]"
			}
			out = append(out, say("cli.status.needs-you", "mac", n.Mac, "text", n.Text, "action", action))
		}
	}
	for _, a := range view.Alarms {
		out = append(out, "! "+a.Text)
	}
	return out
}

// pairingLine is one code, the same on both Macs: the person compares them, and approves in Taskbox on each,
// which asks for Touch ID or the password (the CLI can't). grants: what pairing lets peer do here.
func pairingLine(peer, code, grants string) string {
	s := say("cli.pairing", "peer", peer, "code", engine.Spaced(code))
	if grants != "" {
		s += "\n  " + grants
	}
	return s
}

// where the CLI runs: over ssh, what needs Installer is said as the one command to paste, for this CLI's pkg.
type where struct{ sshVersion string }

func whereOf(io Io) where {
	if io.Version != "" && io.Screen != nil && !io.Screen() {
		return where{sshVersion: io.Version}
	}
	return where{}
}

const releasesRepo = "seams-is/taskbox"

// commandFor is the command that does an action the engine names, where the CLI has one (diagnose.ts).
func commandFor(action string, w where) string {
	switch action {
	case "Connect GitHub", "Reconnect GitHub": // not copy: action names
		return say("diagnose.connect-github")
	case "Open installer", "Reinstall Taskbox": // not copy: action names
		if w.sshVersion != "" {
			return say("diagnose.open-installer-ssh", "repo", releasesRepo, "version", w.sshVersion)
		}
		return say("diagnose.open-installer", "repo", releasesRepo)
	case say("app.accept-key"):
		return say("cli.accept-key")
	case say("app.hand-over-key"):
		return say("cli.hand-over-key")
	case say("app.new-tls-key"):
		return say("cli.new-tls-key")
	}
	return action
}

// checkLines is taskbox check's lines: each failing check and each service waiting on a person, with its fix.
func checkLines(name string, failing []string, offered []engine.OfferRow, fileVault bool, w where, stuck []string) []string {
	var checks []string
	for _, c := range failing {
		if i, ok := engine.CHECK_INFO[c]; !ok || i.Row == "" {
			checks = append(checks, c)
		}
	}
	var waiting []engine.OfferRow
	for _, o := range offered {
		if o.NeedsYou {
			waiting = append(waiting, o)
		}
	}
	var fv []string
	if fileVault {
		fv = []string{name + ": " + say("check.filevault")}
	}
	if len(checks) == 0 && len(waiting) == 0 {
		return append([]string{say("diagnose.all-pass", "mac", name)}, fv...)
	}
	var out []string
	for _, c := range checks {
		i, ok := engine.CHECK_INFO[c]
		switch {
		case !ok:
			out = append(out, say("diagnose.unknown-check", "mac", name, "check", c))
		case i.Fix != "":
			out = append(out, say("diagnose.fails", "mac", name, "text", i.Text, "fix", commandFor(i.Fix, w)))
		case c == "job-stuck":
			out = append(out, name+": "+engine.StuckText(stuck))
		default:
			out = append(out, name+": "+i.Text)
		}
	}
	for _, o := range waiting {
		if o.Action != "" {
			out = append(out, say("diagnose.waiting-fix", "mac", name, "offer", engine.OFFER_NAMES[o.Type], "detail", o.Detail, "fix", commandFor(o.Action, w)))
		} else {
			out = append(out, name+": "+engine.OFFER_NAMES[o.Type]+": "+o.Detail)
		}
	}
	return append(out, fv...)
}

type vmLine struct {
	Name     string  `json:"name"`
	State    string  `json:"state"`
	Progress string  `json:"progress"`
	For      string  `json:"for"`
	Since    float64 `json:"since"`
}

// vmLines is taskbox vm list's lines. A VM waiting for its image says how far the download is.
func vmLines(name string, vms []vmLine) []string {
	if len(vms) == 0 {
		return []string{say("diagnose.no-vms", "mac", name)}
	}
	state := func(x vmLine) string {
		if x.State != "downloading" {
			return x.State
		}
		if x.Progress != "" {
			return say("diagnose.downloading-at", "progress", x.Progress)
		}
		return say("diagnose.downloading")
	}
	w, sw := 0, 9
	for _, x := range vms {
		w = max(w, js.Len(x.Name))
		sw = max(sw, js.Len(state(x)))
	}
	w += 2
	out := make([]string, len(vms))
	for i, x := range vms {
		since := ""
		if x.Since != 0 {
			since = say("diagnose.since", "time", hhmm(x.Since)) + "  "
		}
		out[i] = js.PadEnd(x.Name, w) + " " + js.PadEnd(state(x), sw) + " " + since + x.For
	}
	return out
}

// exportStatus is the OTLP export's last result (otlp.ts ExportStatus).
type exportStatus struct {
	Endpoint string  `json:"endpoint"`
	Ok       float64 `json:"ok"`
	Failed   *struct {
		At  float64 `json:"at"`
		Why string  `json:"why"`
	} `json:"failed"`
	Failures float64 `json:"failures"`
	Dropped  float64 `json:"dropped"`
}

// exportText is where the export goes, when it last went, and what didn't (about.ts).
func exportText(x exportStatus) string {
	parts := []string{say("about.export-to", "url", x.Endpoint)}
	if x.Ok != 0 {
		parts = append(parts, say("about.export-ok", "time", when(x.Ok)))
	} else {
		parts = append(parts, say("about.export-none"))
	}
	if x.Failed != nil {
		parts = append(parts, say("about.export-failed", "n", x.Failures, "time", when(x.Failed.At), "why", x.Failed.Why))
	}
	if x.Dropped != 0 {
		parts = append(parts, say("about.export-dropped", "n", x.Dropped))
	}
	return strings.Join(parts, "; ")
}

// took is how long, said short: "40 s", "12 min", "2 h 5 min".
func took(ms float64) string {
	s := math.Max(0, js.Round(ms/1000))
	if s < 60 {
		return say("cli.secs", "n", s)
	}
	m := js.Round(s / 60)
	if m < 60 {
		return say("cli.mins", "n", m)
	}
	if math.Mod(m, 60) != 0 {
		return say("cli.hours-mins", "h", math.Floor(m/60), "m", math.Mod(m, 60))
	}
	return say("cli.hours", "h", math.Floor(m/60))
}

var marks = map[string]string{"done": "✓", "failed": "✗", "skipped": "-", "stopped": "■", "doing": "▸"}

// checklist is a job's checklist, a line a step: taskbox's own setup steps, then the job's, each with how long it
// took.
func checklist(p engine.JobProgress, now int64) []string {
	width := 0
	for _, s := range p.Steps {
		width = max(width, js.Len(s.Name))
	}
	var out []string
	for _, s := range p.Steps {
		end := float64(now)
		if s.End != nil {
			end = *s.End
		}
		ran := took(end - s.At)
		var how string
		switch s.State {
		case "doing":
			how = say("cli.so-far", "took", took(float64(now)-s.At))
		case "skipped":
			how = say("cli.skipped")
		case "stopped":
			how = say("cli.took-stopped", "took", ran)
		case "failed":
			how = say("cli.took-failed", "took", ran)
		default:
			how = ran
		}
		mark, ok := marks[s.State]
		if !ok {
			mark = "?"
		}
		out = append(out, mark+" "+js.PadEnd(s.Name, width)+"  "+how)
	}
	if p.More != nil && *p.More != 0 {
		steps := say("cli.checklist.steps")
		if *p.More == 1 {
			steps = say("cli.checklist.step")
		}
		out = append(out, say("cli.checklist.more", "n", js.Grouped(*p.More), "steps", steps))
	}
	if p.Percent != nil {
		l := copy.Num(*p.Percent) + "%"
		if p.Text != nil && *p.Text != "" {
			l += ", " + *p.Text
		}
		out = append(out, l)
	}
	return out
}

var durationRe = regexp.MustCompile(`^(\d+)(s|m|h)$`)

// durationOf reads "90s", "30m", "2h": a service's time; false when it isn't one.
func durationOf(t string) (float64, bool) {
	m := durationRe.FindStringSubmatch(js.Trim(t))
	if m == nil {
		return 0, false
	}
	return js.Number(m[1]) * map[string]float64{"s": 1000, "m": 60_000, "h": 3_600_000}[m[2]], true
}

var (
	refRe   = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,200}$`)
	ownerRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	httpsRe = regexp.MustCompile(`^https://[^\s'"@]+$`)
)

// repoOf reads owner/name@ref or https://host/path@ref: a public git repo at a commit, branch or tag.
func repoOf(spec string) (repo, ref string, ok bool) {
	at := strings.LastIndex(spec, "@")
	if at <= 0 {
		return "", "", false
	}
	name, ref := spec[:at], spec[at+1:]
	if !refRe.MatchString(ref) || strings.HasPrefix(ref, "-") {
		return "", "", false
	}
	if ownerRe.MatchString(name) {
		return "https://github.com/" + name + ".git", ref, true
	}
	if httpsRe.MatchString(name) {
		return name, ref, true
	}
	return "", "", false
}

// The machine typed names (machines.ts named): this one alone when it is this one; by id, or by name in any case.
type idName struct{ id, name string }

func named(self idName, ready []idName, typed string) []idName {
	t := js.Trim(typed)
	if t == self.id || strings.ToLower(t) == strings.ToLower(self.name) {
		return []idName{self}
	}
	var out []idName
	for _, p := range ready {
		if p.id == t || strings.ToLower(p.name) == strings.ToLower(t) {
			out = append(out, p)
		}
	}
	return out
}

func sameName(typed string, hits []idName) string {
	ids := make([]string, len(hits))
	for i, h := range hits {
		ids[i] = h.id
	}
	return say("machines.same-name", "name", js.Trim(typed), "ids", strings.Join(ids, ", "))
}

// macRow is one Mac on this network, to pick one to pair with (machines.ts MacRow).
type macRow struct {
	Name     string  `json:"name"`
	Address  *string `json:"address"`
	Online   bool    `json:"online"`
	LastSeen float64 `json:"lastSeen"`
	Paired   bool    `json:"paired"`
	Taskbox  string  `json:"taskbox"`
	Why      string  `json:"why"`
}

func (m macRow) address() string {
	if m.Address == nil {
		return ""
	}
	return *m.Address
}

var (
	bracketed = regexp.MustCompile(`^\[(.*)\](:\d+)?$`)
	withPort  = regexp.MustCompile(`^([^:]+):\d+$`)
)

// label is "100.64.0.2:47821", a full MagicDNS name, or "mac-b" to what it names on the tailnet: an address or a
// first label.
func label(a string) string {
	h := strings.ToLower(js.Trim(a))
	h = bracketed.ReplaceAllString(h, "$1")
	h = withPort.ReplaceAllString(h, "$1")
	h = strings.TrimSuffix(h, ".")
	if isIP(h) {
		return h
	}
	return strings.SplitN(h, ".", 2)[0]
}

func isIP(s string) bool {
	_, err := netip.ParseAddr(s)
	return err == nil
}

// isAddress: a typed address ("192.168.1.20", "192.168.1.20:47821"), not a name: tried as it is when no row has it.
func isAddress(typed string) bool { return isIP(label(typed)) }

// pick is a typed name (or tailnet name, or address) to its row: the Mac, or why it can't be picked; neither when
// nothing has that name.
func pick(macs []macRow, typed string) (*macRow, string) {
	t := label(typed)
	if t == "" {
		return nil, ""
	}
	var hits []macRow
	for _, m := range macs {
		if m.address() == t || strings.ToLower(m.Name) == t {
			hits = append(hits, m)
		}
	}
	if len(hits) == 0 {
		return nil, ""
	}
	m := hits[0]
	for _, x := range hits {
		if x.Why == "" {
			m = x
			break
		}
	}
	if m.Why != "" {
		return nil, say("macs.is", "mac", m.Name, "why", m.Why)
	}
	return &m, ""
}

// rowLine is each Mac's line: "mac-b        online, taskbox set up". One found nearby shows its address too.
func rowLine(m macRow, now int64, width int, local bool) string {
	var whereNow string
	switch {
	case m.Online:
		whereNow = say("macs.online")
	case m.LastSeen != 0:
		whereNow = say("macs.last-seen", "when", since(float64(now), m.LastSeen))
	default:
		whereNow = say("macs.offline-row")
	}
	var tb string
	switch {
	case m.Taskbox == "installed":
		tb = say("macs.set-up")
	case m.Taskbox == "setting-up":
		tb = say("macs.setting-up")
	case m.Taskbox == "not-set-up":
		tb = say("macs.not-set-up")
	case m.Online && !m.Paired:
		tb = say("macs.not-answering")
	}
	if m.Paired {
		return js.PadEnd(m.Name, width) + " " + say("macs.paired")
	}
	var parts []string
	for _, p := range []string{whereNow, tb} {
		if p != "" {
			parts = append(parts, p)
		}
	}
	if local && m.address() != "" {
		parts = append(parts, m.address())
	}
	return js.PadEnd(m.Name, width) + " " + strings.Join(parts, ", ")
}

func since(now, t float64) string {
	s := math.Max(0, js.Round((now-t)/1000))
	switch {
	case s < 90:
		return say("time.just-now")
	case s < 90*60:
		return say("time.min-ago", "n", js.Round(s/60))
	case s < 36*3600:
		return say("time.h-ago", "n", js.Round(s/3600))
	}
	return say("time.d-ago", "n", js.Round(s/86400))
}

// isDirectAddress: an IPv4 address on a network here (direct.ts), never loopback, multicast or a tailnet's.
func isDirectAddress(ip string) bool {
	a, err := netip.ParseAddr(ip)
	if err != nil || !a.Is4() || a.Zone() != "" || strings.Count(ip, ".") != 3 {
		return false
	}
	for _, o := range strings.Split(ip, ".") {
		if len(o) > 1 && o[0] == '0' {
			return false
		}
	}
	b := a.As4()
	return b[0] != 0 && b[0] != 127 && b[0] < 224 && !(b[0] == 100 && b[1] >= 64 && b[1] <= 127)
}

var imageRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?(/[a-z0-9]+([._-][a-z0-9]+)*)+(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})$`)

// imageProblem: a VM's image is a registry reference, host/path:tag or host/path@sha256:digest (work/order.ts).
func imageProblem(image string) string {
	if js.Len(image) <= 300 && imageRe.MatchString(image) {
		return ""
	}
	return say("order.image")
}

var trailingSlashes = regexp.MustCompile(`(.)/+$`)

// serveFolderProblem: never the disk, the home folder or a folder above it, whose files would all be online.
func serveFolderProblem(dir, home string) string {
	d := trailingSlashes.ReplaceAllString(normalize(dir), "$1")
	if d == "/" || d == home || strings.HasPrefix(home, d+"/") {
		return say("serve.too-wide", "dir", d)
	}
	return ""
}

// normalize is node's path.normalize: . and .. worked out, repeated slashes made one, a trailing one kept.
func normalize(p string) string {
	if p == "" {
		return "."
	}
	trailing := strings.HasSuffix(p, "/")
	c := path.Clean(p)
	if trailing && c != "/" {
		c += "/"
	}
	return c
}

// CheckLines is taskbox check's lines as the background process words them (for taskbox report and the checks op).
func CheckLines(name string, failing []string, offered []engine.OfferRow, fileVault bool, stuck []string) []string {
	return checkLines(name, failing, offered, fileVault, where{}, stuck)
}

// VMLines is taskbox vm list's lines, from the vms as JSON.
func VMLines(name string, vms []byte) []string {
	var v []vmLine
	json.Unmarshal(vms, &v)
	return vmLines(name, v)
}
