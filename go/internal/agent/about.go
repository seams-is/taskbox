package agent

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// taskbox about (about.ts): what this Mac's taskbox is, read now, for a person or an agent diagnosing it. Every read
// is Apple's own tool by full path, or a file taskbox placed or read at start; nothing is changed. No key, token or
// secret is in it.

// UpdateSaid is what Taskbox said of its last update check (the update-said op).
type UpdateSaid struct {
	At      int64  `json:"at"`
	State   string `json:"state"`
	Version string `json:"version,omitempty"`
	Why     string `json:"why,omitempty"`
	Waits   bool   `json:"waits,omitempty"`
}

var UpdateStates = []string{"found", "up-to-date", "checked", "failed"}

// UpdateSaidText is the last check, in words, at time.
func UpdateSaidText(u UpdateSaid, t string) string {
	or := func(s string) string {
		if s == "" {
			return copy.Say("about.unread")
		}
		return s
	}
	switch u.State {
	case "failed":
		return copy.Say("update.said-failed", "time", t, "why", or(u.Why))
	case "found":
		if u.Waits {
			return copy.Say("update.said-ready", "time", t, "version", or(u.Version))
		}
		return copy.Say("update.said-found", "time", t, "version", or(u.Version))
	case "up-to-date":
		return copy.Say("update.said-newest", "time", t)
	}
	return copy.Say("update.said-checked", "time", t)
}

// Started is why this process started: clean when a restart or an update asked for it, not a crash.
type Started struct {
	At    int64  `json:"at"`
	Why   string `json:"why"`
	Clean bool   `json:"clean,omitempty"`
}

type Updates struct {
	Open bool        `json:"open"`
	Said *UpdateSaid `json:"said,omitempty"`
}

// AgentPart is what the agent knows of itself.
type AgentPart struct {
	Name      string      `json:"name"`
	Version   string      `json:"version"` // the running process's own version
	Pid       int         `json:"pid"`
	Started   Started     `json:"started"`
	Install   InstallPart `json:"install"`
	Updates   *Updates    `json:"updates,omitempty"`
	Telemetry *Snapshot   `json:"telemetry,omitempty"`
	Shares    *bool       `json:"shares,omitempty"`
}

type InstallPart struct {
	State   string `json:"state"`
	Version string `json:"version"`
}

type Launchd struct {
	Label    string `json:"label"`
	State    string `json:"state"`
	Pid      int    `json:"pid,omitempty"`
	LastExit string `json:"lastExit,omitempty"`
}

type Pkg struct {
	Version string `json:"version"`
	At      int64  `json:"at"`
}

type AppPart struct {
	Path    string `json:"path"`
	Version string `json:"version,omitempty"`
}

type CLIPart struct {
	Path    string `json:"path"`
	Target  string `json:"target,omitempty"`
	Version string `json:"version,omitempty"`
}

type TartPart struct {
	Path    string `json:"path"`
	Present bool   `json:"present"`
	Version string `json:"version"`
}

type DiskPart struct {
	FreeGB *float64 `json:"freeGB,omitempty"`
}

type MemoryPart struct {
	TotalGB    *float64 `json:"totalGB,omitempty"`
	VMBudgetGB *float64 `json:"vmBudgetGB,omitempty"`
	VMsGB      *float64 `json:"vmsGB,omitempty"`
	Pressure   string   `json:"pressure,omitempty"`
}

type TailscalePart struct {
	State   string `json:"state"`
	Address string `json:"address,omitempty"`
}

// MacPart is what is read from the Mac.
type MacPart struct {
	Identity  string        `json:"identity,omitempty"`
	Path      string        `json:"path,omitempty"`
	Launchd   Launchd       `json:"launchd"`
	App       AppPart       `json:"app"`
	CLI       CLIPart       `json:"cli"`
	Pkg       *Pkg          `json:"pkg,omitempty"`
	Tart      TartPart      `json:"tart"`
	Softnet   bool          `json:"softnet"`
	MacOS     string        `json:"macos,omitempty"`
	Disk      DiskPart      `json:"disk"`
	Memory    MemoryPart    `json:"memory"`
	Tailscale TailscalePart `json:"tailscale"`
	Direct    *[]string     `json:"direct,omitempty"`
}

// About is the whole answer; its JSON is about.ts's, key for key.
type About struct {
	AgentPart
	MacPart
}

// Label is the agent's launchd label (launchagent.ts LABEL).
func Label(dev bool) string {
	if dev {
		return "is.seams.taskbox.dev.agent"
	}
	return "is.seams.taskbox.agent"
}

// Unread is nothing read: a Mac that couldn't read itself (tests, a fake host) still answers with what the agent knows.
func Unread(dev bool) MacPart {
	var m MacPart
	m.Launchd = Launchd{Label: Label(dev), State: "not loaded"} // not copy: a state
	m.Tailscale.State = "unread"
	return m
}

// AboutReads is what readMac reads with.
type AboutReads struct {
	UID       int
	Exe       string
	Label     string
	Identity  string
	App       string
	CLI       string
	PkgID     string
	TartPath  string
	TartVer   string
	Softnet   func() bool
	Tailscale func() string
	Address   func() string
	Direct    func() []string
}

var (
	versionRe = regexp.MustCompile(`^[0-9][0-9A-Za-z.+-]{0,40}$`)
	topRe     = regexp.MustCompile(`^\t[a-z]`)
	macosRe   = regexp.MustCompile(`^[0-9.]{1,20}$`)
	pkgVerRe  = regexp.MustCompile(`(?m)^version: (.+)$`)
	pkgAtRe   = regexp.MustCompile(`(?m)^install-time: (\d+)$`)
)

// LaunchdOf reads launchctl print's own words: "state = running", "pid = 123", "last exit code = 0".
func LaunchdOf(label, text string) Launchd {
	if text == "" {
		return Launchd{Label: label, State: "not loaded"} // not copy: a state
	}
	var top []string
	for _, l := range strings.Split(text, "\n") {
		if topRe.MatchString(l) {
			top = append(top, l)
		}
	}
	get := func(k string) string {
		re := regexp.MustCompile(`(?m)^\t` + regexp.QuoteMeta(k) + ` = (.+)$`)
		if m := re.FindStringSubmatch(strings.Join(top, "\n")); m != nil {
			return strings.TrimSpace(m[1])
		}
		return ""
	}
	l := Launchd{Label: label, State: get("state"), LastExit: get("last exit code")}
	if l.State == "" {
		l.State = "unknown"
	}
	if n, err := strconv.Atoi(get("pid")); err == nil && n > 0 {
		l.Pid = n
	}
	return l
}

// PkgOf reads pkgutil --pkg-info's "version: 4.0.0" and "install-time: 1765100000".
func PkgOf(text string) *Pkg {
	v := pkgVerRe.FindStringSubmatch(text)
	t := pkgAtRe.FindStringSubmatch(text)
	if v == nil || t == nil {
		return nil
	}
	ver := strings.TrimSpace(v[1])
	n, _ := strconv.ParseInt(t[1], 10, 64)
	if !versionRe.MatchString(ver) || n <= 0 {
		return nil
	}
	return &Pkg{Version: ver, At: n * 1000}
}

// FinderFree reads what Finder shows as available (Foundation's key, through osascript's JavaScript bridge).
var FinderFree = []string{"/usr/bin/osascript", "-l", "JavaScript", "-e",
	// not copy: a script for osascript
	`ObjC.import("Foundation"); var v = Ref(); $.NSURL.fileURLWithPath("/").getResourceValueForKeyError(v, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null); String(ObjC.unwrap(v[0]))`}

// PressureSysctl is XNU's memory pressure level: 1 normal, 2 warning, 4 critical (work/guard.ts).
const PressureSysctl = "kern.memorystatus_vm_pressure_level"

func PressureOf(out string) string {
	return map[string]string{"1": "normal", "2": "warning", "4": "critical"}[strings.TrimSpace(out)] // not copy: XNU's own names
}

// RunOut runs argv (10 s, 256 KB at most) and gives its trimmed stdout, or "" when it failed.
func RunOut(argv ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	b, err := cmd.Output()
	if err != nil || len(b) > 256_000 {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func gbOf(bytes float64) float64 { return math.Round(bytes/1e9*10) / 10 }

// ReadMac reads the Mac's side of about, every read at once.
func ReadMac(r AboutReads) MacPart {
	reads := [][]string{
		{"/bin/launchctl", "print", "gui/" + strconv.Itoa(r.UID) + "/" + r.Label},
		{"/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", r.App + "/Contents/Info.plist"},
		nil, nil,
		{"/usr/bin/sw_vers", "-productVersion"},
		FinderFree,
		{"/usr/sbin/sysctl", "-n", "hw.memsize"},
		{"/usr/sbin/sysctl", "-n", PressureSysctl},
	}
	if _, err := os.Stat(r.CLI); err == nil {
		reads[2] = []string{r.CLI, "--version"}
	}
	if r.PkgID != "" {
		reads[3] = []string{"/usr/sbin/pkgutil", "--pkg-info", r.PkgID}
	}
	outs := make([]string, len(reads))
	var tailscale string
	var wg sync.WaitGroup
	for i, a := range reads {
		if a == nil {
			continue
		}
		wg.Go(func() { outs[i] = RunOut(a...) })
	}
	wg.Go(func() { tailscale = r.Tailscale() })
	wg.Wait()
	var m MacPart
	m.Identity = r.Identity
	if strings.HasPrefix(r.Exe, "/") {
		m.Path = r.Exe
	}
	m.Launchd = LaunchdOf(r.Label, outs[0])
	m.App.Path = r.App
	if versionRe.MatchString(outs[1]) {
		m.App.Version = outs[1]
	}
	m.CLI.Path = r.CLI
	if t, err := filepath.EvalSymlinks(r.CLI); err == nil && t != r.CLI {
		m.CLI.Target = t
	}
	if versionRe.MatchString(outs[2]) {
		m.CLI.Version = outs[2]
	}
	m.Pkg = PkgOf(outs[3])
	m.Tart.Path, m.Tart.Version = r.TartPath, r.TartVer
	if st, err := os.Stat(r.TartPath); err == nil && st.Mode().IsRegular() {
		m.Tart.Present = true
	}
	m.Softnet = r.Softnet()
	if macosRe.MatchString(outs[4]) {
		m.MacOS = outs[4]
	}
	if free, err := strconv.ParseFloat(outs[5], 64); err == nil && free > 0 {
		m.Disk.FreeGB = ptrTo(gbOf(free))
	}
	if total, err := strconv.ParseFloat(outs[6], 64); err == nil && total > 0 {
		m.Memory.TotalGB = ptrTo(gbOf(total))
		if ram := math.Floor(total / (1 << 30)); ram > 0 {
			m.Memory.VMBudgetGB = ptrTo(engine.VMBudgetGB(ram))
		}
	}
	m.Memory.Pressure = PressureOf(outs[7])
	m.Tailscale.State = tailscale
	m.Tailscale.Address = r.Address()
	if r.Direct != nil {
		d := r.Direct()
		m.Direct = &d
	}
	return m
}

func when(t int64) string { return time.UnixMilli(t).UTC().Format("2006-01-02 15:04") }

func padEnd(s string, n int) string {
	if k := js.Len(s); k < n {
		return s + strings.Repeat(" ", n-k)
	}
	return s
}

// AboutLines is the answer as a person reads it, one line a row: the same text in the CLI and in Taskbox's menu.
func AboutLines(a *About) []string {
	unread := copy.Say("about.unread")
	row := func(label string, parts ...string) string {
		var p []string
		for _, s := range parts {
			if s != "" {
				p = append(p, s)
			}
		}
		return "  " + padEnd(copy.Say(label), 10) + " " + strings.Join(p, ", ")
	}
	at := func(what, path string) string {
		if path != "" {
			return copy.Say("about.at", "what", what, "path", path)
		}
		return what
	}
	or := func(s, d string) string {
		if s == "" {
			return d
		}
		return s
	}
	var ins string
	switch {
	case a.Pkg != nil:
		ins = copy.Say("about.pkg", "version", a.Pkg.Version, "when", when(a.Pkg.At))
	case a.Identity == "dev":
		ins = copy.Say("about.dev-build")
	default:
		ins = copy.Say("about.no-receipt")
	}
	title := "about.title"
	if a.Identity == "dev" {
		title = "about.title-dev"
	}
	l := a.Launchd
	pid, exit := "", ""
	if l.Pid > 0 {
		pid = copy.Say("about.pid", "pid", l.Pid)
	}
	if l.LastExit != "" {
		id := "about.last-exit"
		if a.Started.Clean && (l.LastExit == "1" || l.LastExit == "75") {
			id = "about.last-exit-restart"
		}
		exit = copy.Say(id, "code", l.LastExit)
	}
	cli := at(or(a.CLI.Version, copy.Say("about.not-found")), a.CLI.Path)
	if a.CLI.Target != "" {
		cli += " -> " + a.CLI.Target
	}
	tart := copy.Say("about.tart-missing")
	if a.Tart.Present {
		tart = copy.Say("about.at", "what", a.Tart.Version, "path", a.Tart.Path)
	}
	soft := "about.no-softnet"
	if a.Softnet {
		soft = "about.softnet"
	}
	disk := unread
	if a.Disk.FreeGB != nil {
		disk = copy.Say("about.disk-free", "n", *a.Disk.FreeGB)
	}
	mem, budget, pressure := unread, "", ""
	if a.Memory.TotalGB != nil {
		mem = copy.Say("unit.gb", "n", *a.Memory.TotalGB)
	}
	if a.Memory.VMBudgetGB != nil {
		used := 0.0
		if a.Memory.VMsGB != nil {
			used = *a.Memory.VMsGB
		}
		budget = copy.Say("about.vm-budget", "total", *a.Memory.VMBudgetGB, "used", math.Round(used*10)/10)
	}
	if a.Memory.Pressure != "" {
		pressure = copy.Say("about.pressure", "pressure", a.Memory.Pressure)
	}
	out := []string{
		copy.Say(title, "mac", a.Name, "version", a.Version, "state", a.Install.State),
		row("about.label-agent", copy.Say("about.agent", "version", a.Version, "pid", a.Pid, "when", when(a.Started.At), "why", a.Started.Why)),
		row("about.label-runs-from", or(a.Path, unread)),
		row("about.label-launchd", l.Label+": "+l.State, pid, exit),
		row("about.label-app", at(or(a.App.Version, copy.Say("about.not-found")), a.App.Path)),
		row("about.label-cli", cli),
		row("about.label-installed", ins),
		row("about.label-tart", tart+"; "+copy.Say(soft)),
		row("about.label-macos", or(a.MacOS, unread)),
		row("about.label-disk", disk),
		row("about.label-memory", mem, budget, pressure),
		row("about.label-tailscale", a.Tailscale.State, a.Tailscale.Address),
	}
	if a.Direct != nil {
		d := copy.Say("about.no-address")
		if len(*a.Direct) > 0 {
			d = strings.Join(*a.Direct, ", ")
		}
		out = append(out, row("about.label-direct", d))
	}
	if a.Shares != nil {
		s := "about.not-shared"
		if *a.Shares {
			s = "about.shared"
		}
		out = append(out, row("about.label-sharing", copy.Say(s)))
	}
	if a.Telemetry != nil {
		for _, r := range TelemetryLines(a.Telemetry) {
			out = append(out, row(r[0], r[1]))
		}
	}
	if u := a.Updates; u != nil {
		var t string
		switch {
		case !u.Open:
			t = copy.Say("update.about-closed")
		case u.Said != nil:
			t = UpdateSaidText(*u.Said, when(u.Said.At))
		default:
			t = copy.Say("update.about-none")
		}
		out = append(out, row("about.label-updates", t))
	}
	return out
}

func mbText(bytes float64) string { return copy.Say("unit.mb", "n", math.Round(bytes/1e6)) }

func span(secs float64) string {
	switch {
	case secs < 3600:
		return copy.Say("about.mins", "n", math.Floor(secs/60))
	case secs < 86_400:
		return copy.Say("about.hours", "n", math.Floor(secs/3600))
	}
	return copy.Say("about.days", "n", math.Floor(secs/86_400))
}

// TelemetryLines are a few plain rows of the snapshot: label id, text.
func TelemetryLines(t *Snapshot) [][2]string {
	p := t.Process
	using := copy.Say("about.using", "memory", mbText(p.Memory), "cpu", math.Round(p.CPU.User+p.CPU.System), "up", span(p.Uptime))
	if t.App != nil {
		using += "; " + copy.Say("about.using-app", "memory", mbText(t.App.Memory), "up", span(t.App.Uptime))
	} else {
		using += "; " + copy.Say("about.app-quiet")
	}
	var n [3]int
	for _, a := range t.Active {
		for i := range n {
			n[i] += a[i]
		}
	}
	ended := 0
	for _, v := range t.Ended.n {
		ended += v
	}
	failed := t.Ended.n["failure"] + t.Ended.n["timeout"] + t.Ended.n["error"]
	w := t.Workers
	out := [][2]string{{"about.label-using", using}, {"about.label-jobs", copy.Say("about.jobs", "running", n[1]+n[2], "queued", n[0], "ended", ended, "failed", failed)}}
	if paired := w.Available + w.Busy + w.Offline; paired > 0 {
		out = append(out, [2]string{"about.label-paired", copy.Say("about.paired", "reachable", w.Available+w.Busy, "of", paired)})
	}
	if t.Export != nil {
		out = append(out, [2]string{"about.label-export", ExportText(t.Export)})
	}
	return out
}

// ExportText is OTLP export in words: where to, when it last went, and what didn't.
func ExportText(x *ExportStatus) string {
	parts := []string{copy.Say("about.export-to", "url", x.Endpoint)}
	if x.OK != 0 {
		parts = append(parts, copy.Say("about.export-ok", "time", when(x.OK)))
	} else {
		parts = append(parts, copy.Say("about.export-none"))
	}
	if x.Failed != nil {
		parts = append(parts, copy.Say("about.export-failed", "n", x.Failures, "time", when(x.Failed.At), "why", x.Failed.Why))
	}
	if x.Dropped > 0 {
		parts = append(parts, copy.Say("about.export-dropped", "n", x.Dropped))
	}
	return strings.Join(parts, "; ")
}
