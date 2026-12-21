package host

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"os/user"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/run"
)

// Apple's own tools, by full path.
const (
	SwVers   = "/usr/bin/sw_vers"
	Sysctl   = "/usr/sbin/sysctl"
	Pmset    = "/usr/bin/pmset"
	Fdesetup = "/usr/bin/fdesetup"
	Dscl     = "/usr/bin/dscl"
	Scutil   = "/usr/sbin/scutil"
	Open     = "/usr/bin/open"
	// UsersSettings is System Settings > Users & Groups, where an account is added (macOS 13 and later).
	UsersSettings = "x-apple.systempreferences:com.apple.Users-Groups-Settings.extension"
	// Sntp asks the Mac's own time server for the offset and prints it; it sets nothing.
	Sntp = "/usr/bin/sntp"
	// Osascript reads free space as macOS counts it ("available" in Finder, purgeable space included, which statfs
	// leaves out), through Foundation.
	Osascript = "/usr/bin/osascript"
)

// How often each reading is made again.
const (
	ClockEveryMs     = 30 * 60_000 // the clock against the time server: one UDP query
	FileVaultEveryMs = 60 * 60_000 // FileVault rarely changes, and is announced to peers
	SlowEveryMs      = 60_000      // sleep settings and memory pressure move slowly
	DiskEveryMs      = 60_000
	// PressureMs: memory pressure above normal this long holds new work back (a reason, never Needs you).
	PressureMs = 10 * 60_000
)

// Disk room in Finder's GB (10^9 bytes). VM work needs room to pull and clone a VM; below the hard floor any new
// work waits and the newest is ended, so the disk never fills.
const (
	DiskVMGB   = 60
	DiskHardGB = 10
)

// SoftnetPath is the root-owned setuid Softnet the pkg places, in a folder of root's only the Mac's taskbox account
// may open. VM work needs it: without it a VM could reach the LAN.
const SoftnetPath = "/Library/Application Support/Taskbox/network/softnet"

const gb = 1 << 30

// not copy: a script for osascript
const availableJS = `ObjC.import("Foundation"); const k = $.NSURLVolumeAvailableCapacityForImportantUsageKey; String(ObjC.unwrap($.NSURL.fileURLWithPath(HOME).resourceValuesForKeysError($([k]), null).objectForKey(k)))`

var (
	fvOn   = regexp.MustCompile(`(?m)^FileVault is On\b`)
	fvOff  = regexp.MustCompile(`(?m)^FileVault is Off\b`)
	ntpRe  = regexp.MustCompile(`(?m)^\s*server\s+([A-Za-z0-9.-]{1,253})\s*$`)
	sntpRe = regexp.MustCompile(`(?m)^\s*([+-]?\d+(?:\.\d+)?)\s+\+/-`)
	nameRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$`)
	guidRe = regexp.MustCompile(`^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$`)
	gUIDRe = regexp.MustCompile(`(?i)GeneratedUID:\s*([0-9A-F-]{36})`)
	uIDRe  = regexp.MustCompile(`UniqueID:\s*(\d+)`)
)

// FileVaultOf reads fdesetup status: "FileVault is On." or "FileVault is Off."; anything else is unknown (known false).
func FileVaultOf(out string) (on, known bool) {
	if fvOn.MatchString(out) {
		return true, true
	}
	return false, fvOff.MatchString(out)
}

// SoftnetReady is whether the file is Softnet as the pkg places it: a regular file, root's, setuid.
func SoftnetReady(path string) bool {
	fi, err := os.Stat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode()&os.ModeSetuid == 0 {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && st.Uid == 0
}

// TimeServer is the time server macOS itself uses (Date & Time settings write it to /etc/ntp.conf), else Apple's.
func TimeServer(conf string) string {
	if b, err := os.ReadFile(conf); err == nil {
		if m := ntpRe.FindSubmatch(b); m != nil {
			return string(m[1])
		}
	}
	return "time.apple.com"
}

// SntpOffsetMs is sntp's answer, "+0.012345 +/- 0.011702 time.apple.com 17.253.28.45", as the offset in ms; ok is
// false for none.
func SntpOffsetMs(out string) (ms float64, ok bool) {
	m := sntpRe.FindStringSubmatch(out)
	if m == nil {
		return 0, false
	}
	f, err := strconv.ParseFloat(m[1], 64)
	return f * 1000, err == nil
}

// AccountsOf reads dscl . -list /Users UniqueID and GeneratedUID, as "name   value" lines: the accounts of this
// Mac's people, by UID 501 and up, leaving out macOS's own (_name, nobody) and any name a shell or path could read
// as more.
func AccountsOf(ids, guids string) []engine.Account {
	g := map[string]string{}
	for _, l := range strings.Split(guids, "\n") {
		if p := strings.Fields(l); len(p) == 2 {
			g[p[0]] = strings.ToUpper(p[1])
		}
	}
	out := []engine.Account{}
	for _, l := range strings.Split(ids, "\n") {
		p := strings.Fields(l)
		if len(p) < 2 {
			continue
		}
		name := p[0]
		uid, err := strconv.ParseInt(p[1], 10, 64)
		guid := g[name]
		if err != nil || uid < 501 || strings.HasPrefix(name, "_") || !nameRe.MatchString(name) || !guidRe.MatchString(guid) {
			continue
		}
		out = append(out, engine.Account{UID: uid, GUID: guid, Name: name})
	}
	return out
}

// TartResult is what the pinned Tart download came to: where it is and whether it was fetched now, or why not.
type TartResult struct {
	OK      bool
	Path    string
	Fetched bool
	Why     string
}

// Tools is what VM work's and GitHub jobs' needs (Tart, GitHub) take on a real Mac (setup/tart.ts, setup/github.ts);
// tests pass fakes.
type Tools interface {
	Tart() TartResult
	Github(progress func(detail string)) Need
}

// RealDeps is what Real is made of. Paired: where each paired machine answers, and whether it was paired on the
// direct path. Networks: how this machine reaches others, Tailscale first (the facts' liveness, and setup's step
// and check); nil is Tailscale alone. Tools may be nil. Nil Now is the wall clock, nil Softnet reads SoftnetPath.
type RealDeps struct {
	Run      run.Runner
	Home     string
	Offers   func() engine.Offers
	Paired   func() []nets.PairedAt
	Now      func() int64
	Softnet  func() bool
	Tools    Tools
	Networks []nets.Network
}

// Real is this Mac read for real, through Apple's tools: agent.Host and Setup. Safe for concurrent use.
type Real struct {
	d RealDeps

	mu       sync.Mutex // the cached readings below
	version  int
	memory   float64
	sleepAt  *int64
	sleeping bool
	space    *struct {
		at   int64
		free float64
	}
	highSince  *int64
	pressureAt *int64
	clock      *struct {
		at  int64
		off bool
	}
	fv *struct {
		at    int64
		on    bool
		known bool
	}
}

var _ agent.Host = (*Real)(nil)
var _ Setup = (*Real)(nil)

// NewReal is realHost.
func NewReal(d RealDeps) *Real {
	if d.Now == nil {
		d.Now = func() int64 { return time.Now().UnixMilli() }
	}
	if d.Softnet == nil {
		d.Softnet = func() bool { return SoftnetReady(SoftnetPath) }
	}
	if d.Offers == nil {
		d.Offers = func() engine.Offers { return engine.Offers{} }
	}
	if d.Paired == nil {
		d.Paired = func() []nets.PairedAt { return nil }
	}
	if len(d.Networks) == 0 {
		d.Networks = []nets.Network{nets.TailscaleNetwork(nets.TailscaleDeps{TailnetDeps: nets.TailnetDeps{Run: d.Run}, Now: d.Now})}
	}
	return &Real{d: d}
}

// read runs a program and gives its trimmed output; ok is false when it failed.
func (h *Real) read(argv ...string) (string, bool) {
	r, err := h.d.Run(argv, run.Options{LimitMs: 10_000, MaxBytes: 256_000})
	if err != nil || !r.Ok() {
		return "", false
	}
	return strings.TrimSpace(r.Stdout), true
}

// number is JavaScript's Number() of a read: NaN for none or not a number, 0 for empty.
func number(s string, ok bool) float64 {
	if !ok {
		return math.NaN()
	}
	if s == "" {
		return 0
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return math.NaN()
	}
	return f
}

// MacOS is the macOS major version, 0 if unread. It can't change while this process runs: read once, when it answers.
func (h *Real) MacOS() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.version == 0 {
		out, ok := h.read(SwVers, "-productVersion")
		major, _, _ := strings.Cut(out, ".")
		if n := number(major, ok); !math.IsNaN(n) {
			h.version = int(n)
		}
	}
	return h.version
}

// ramGB can't change while this process runs either.
func (h *Real) ramGB() float64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.memory == 0 {
		if n := number(h.read(Sysctl, "-n", "hw.memsize")) / gb; !math.IsNaN(n) {
			h.memory = n
		}
	}
	return h.memory
}

func (h *Real) sleeps() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if now := h.d.Now(); h.sleepAt == nil || now-*h.sleepAt >= SlowEveryMs {
		out, _ := h.read(Pmset, "-g")
		m := regexp.MustCompile(`(?m)^\s*sleep\s+(\d+)`).FindStringSubmatch(out)
		h.sleepAt, h.sleeping = &now, m != nil && m[1] != "0"
	}
	return h.sleeping
}

// freeGB is the free space in GB; statfs's lower count if osascript doesn't answer.
func (h *Real) freeGB() (float64, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.space != nil && h.d.Now()-h.space.at < DiskEveryMs {
		return h.space.free, nil
	}
	var home bytes.Buffer
	e := json.NewEncoder(&home)
	e.SetEscapeHTML(false)
	e.Encode(h.d.Home)
	bytesFree := number(h.read(Osascript, "-l", "JavaScript", "-e", strings.Replace(availableJS, "HOME", strings.TrimSpace(home.String()), 1)))
	if math.IsNaN(bytesFree) || math.IsInf(bytesFree, 0) || bytesFree <= 0 {
		var s syscall.Statfs_t
		if err := syscall.Statfs(h.d.Home, &s); err != nil {
			return 0, err
		}
		bytesFree = float64(s.Bavail) * float64(s.Bsize)
	}
	h.space = &struct {
		at   int64
		free float64
	}{h.d.Now(), math.Floor(bytesFree / 1e9)}
	return h.space.free, nil
}

// clockOff: the clock's last reading, off by more than SKEW_MS fails signed requests between Macs and Touch ID
// proofs. No answer (offline) keeps the last reading rather than guessing.
func (h *Real) clockOff() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.clock != nil && h.d.Now()-h.clock.at < ClockEveryMs {
		return h.clock.off
	}
	off := h.clock != nil && h.clock.off
	if out, ok := h.read(Sntp, "-t", "5", TimeServer("/etc/ntp.conf")); ok {
		if ms, ok := SntpOffsetMs(out); ok {
			off = math.Abs(ms) > engine.SKEW_MS
		}
	}
	h.clock = &struct {
		at  int64
		off bool
	}{h.d.Now(), off}
	return off
}

// fileVault is the last reading; known is false until one answers.
func (h *Real) fileVault() (on, known bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.fv == nil || h.d.Now()-h.fv.at >= FileVaultEveryMs {
		prev := h.fv
		out, _ := h.read(Fdesetup, "status")
		on, known := FileVaultOf(out)
		if !known && prev != nil {
			on, known = prev.on, prev.known
		}
		h.fv = &struct {
			at    int64
			on    bool
			known bool
		}{h.d.Now(), on, known}
	}
	return h.fv.on, h.fv.known
}

// pressureHigh: kern.memorystatus_vm_pressure_level is 1 normal, 2 high, 4 very high. While it is high it is read
// every turn, so that it clears at once; while normal, once a minute.
func (h *Real) pressureHigh() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.d.Now()
	if h.highSince != nil || h.pressureAt == nil || now-*h.pressureAt >= SlowEveryMs {
		h.pressureAt = &now
		level := number(h.read(Sysctl, "-n", "kern.memorystatus_vm_pressure_level"))
		if level == 1 || math.IsNaN(level) || math.IsInf(level, 0) {
			h.highSince = nil
		} else if h.highSince == nil {
			h.highSince = &now
		}
	}
	return h.highSince != nil && now-*h.highSince >= PressureMs
}

// Name is the Mac's own name.
func (h *Real) Name() string {
	if out, ok := h.read(Scutil, "--get", "LocalHostName"); ok {
		return out
	}
	return "this-mac"
}

// Boot is kern.boottime: tells a crash restart from a reboot.
func (h *Real) Boot() (string, error) {
	out, _ := h.read(Sysctl, "-n", "kern.boottime")
	return out, nil
}

// Facts is what this Mac reads of itself each turn. Each service waits only on the room it needs: a VM's for VM work
// and GitHub jobs, a margin for any.
func (h *Real) Facts() (agent.HostFacts, error) {
	o := h.d.Offers()
	failing := []string{}
	var free float64
	haveFree := false
	if o.Vm || o.Host || o.Github {
		f, err := h.freeGB()
		if err != nil {
			return agent.HostFacts{}, err
		}
		free, haveFree = f, true
	}
	if haveFree && free < DiskHardGB {
		failing = append(failing, "disk-hard")
	} else if haveFree && (o.Vm || o.Github) && free < DiskVMGB {
		failing = append(failing, "disk")
	}
	if (o.Vm || o.Github) && h.MacOS() < 26 {
		failing = append(failing, "macos")
	}
	if (o.Vm || o.Github) && !h.d.Softnet() {
		failing = append(failing, "softnet")
	}
	if (o.Vm || o.Host || o.Github) && h.pressureHigh() {
		failing = append(failing, "memory")
	}
	if h.clockOff() {
		failing = append(failing, "clock")
	}
	looks := make([]nets.Look, len(h.d.Networks))
	for i, n := range h.d.Networks {
		looks[i] = n.Look()
	}
	look := nets.Merged(h.d.Networks, looks, h.d.Paired())
	// Machines talk only over a network: once one is paired over Tailscale, this one needs Tailscale up.
	if look.TailscaleDown {
		failing = append(failing, "tailscale")
	}
	sleeping := h.sleeps()
	ram := math.Floor(h.ramGB())
	net := engine.Network{SelfOnline: look.Up, Peers: map[string]bool{}}
	if look.NotLinked {
		linked := false
		net.Linked = &linked
	}
	p := engine.FactsPatch{RamGB: &ram, Failing: &failing, Sleeps: &sleeping, Network: &net}
	if haveFree && (o.Vm || o.Github) {
		p.Disk = &engine.Disk{Free: free, Need: DiskVMGB}
	}
	if on, known := h.fileVault(); known {
		p.FileVault = &on
	}
	return agent.HostFacts{Facts: p, Addresses: look.Online, Names: look.Names}, nil
}

// Account is the account taskbox runs as, or why it couldn't be read.
func (h *Real) Account() (engine.Account, string) {
	u, err := user.Current()
	name := ""
	if err == nil {
		name = u.Username
	}
	out, _ := h.read(Dscl, ".", "-read", "/Users/"+name, "GeneratedUID", "UniqueID")
	g, id := gUIDRe.FindStringSubmatch(out), uIDRe.FindStringSubmatch(out)
	if err != nil || g == nil || id == nil || id[1] != strconv.Itoa(os.Getuid()) {
		return engine.Account{}, copy.Say("host.no-account-record", "user", name)
	}
	return engine.Account{UID: int64(os.Getuid()), GUID: strings.ToUpper(g[1]), Name: name}, ""
}

// AccountGone: no account has the bound one's GeneratedUID any more.
func (h *Real) AccountGone(a engine.Account) bool {
	out, ok := h.read(Dscl, ".", "-search", "/Users", "GeneratedUID", a.GUID)
	return !ok || out == ""
}

// Checks is only what the Mac itself needs to join. What work needs (space, Softnet, Tart) is each service's own,
// judged every turn; taskbox runs only on Apple silicon, so that needs no check. FileVault is the person's choice:
// only what it means is shown, never a fix.
func (h *Real) Checks(engine.Offers) (failed, shown []string) {
	failed, shown = []string{}, []string{}
	if h.MacOS() < 26 {
		failed = append(failed, copy.Say("check.macos-old"))
	} else {
		shown = append(shown, copy.Say("check.macos-ok"))
	}
	if on, _ := h.fileVault(); on {
		shown = append(shown, copy.Say("check.filevault"))
	}
	return failed, shown
}

// Accounts is this Mac's people's accounts, read only, for the whole-Mac account.
func (h *Real) Accounts() ([]engine.Account, string) {
	ids, ok1 := h.read(Dscl, ".", "-list", "/Users", "UniqueID")
	guids, ok2 := h.read(Dscl, ".", "-list", "/Users", "GeneratedUID")
	if !ok1 || !ok2 {
		return nil, copy.Say("host.dscl-silent")
	}
	return AccountsOf(ids, guids), ""
}

// OpenUsers opens System Settings at Users & Groups (macOS asks an admin; taskbox never does).
func (h *Real) OpenUsers() {
	h.d.Run([]string{Open, UsersSettings}, run.Options{LimitMs: 10_000, MaxBytes: 4_096})
}

// Nearby is Tailscale's read whenever it is installed, running or not, so Add a Mac says when it isn't connected;
// the direct path's (the Macs Bonjour found) only with no Tailscale, or once the person chose Without Tailscale and
// Tailscale isn't up.
func (h *Real) Nearby(withoutTailscale bool) nets.NetworkRead {
	var installed, local *nets.NetworkRead
	for _, n := range h.d.Networks {
		got := n.Nearby()
		switch {
		case got.OK && got.State.Local:
			if local == nil {
				local = &got
			}
		case got.OK && got.State.Running:
			return got
		case installed == nil && (got.OK || got.Why != nets.WhyAbsent):
			installed = &got
		}
	}
	if local != nil && (installed == nil || withoutTailscale) {
		return *local
	}
	if installed != nil {
		return *installed
	}
	if local != nil {
		return *local
	}
	return nets.NetworkRead{Why: nets.WhyAbsent}
}

// Tailscale: taskbox about shows this word, so absent stays "no-app" here.
func (h *Real) Tailscale() string {
	if hl := h.d.Networks[0].Health(); hl != nets.HealthAbsent {
		return string(hl)
	}
	return "no-app"
}

// InstallTailscale opens what the network needs next and says what the person does there.
func (h *Real) InstallTailscale() string { return h.d.Networks[0].Setup() }

// Tools is the pinned Tart, downloaded by hash into taskbox's own folder; Softnet is the pkg's.
func (h *Real) Tools(engine.Offers) Need {
	if h.d.Tools == nil {
		return Need{State: "failed", Detail: copy.Say("host.tart-unwired")}
	}
	t := h.d.Tools.Tart()
	if !t.OK {
		return Need{State: "failed", Detail: t.Why}
	}
	if !h.d.Softnet() {
		return Need{State: "failed", Detail: copy.Say("host.no-softnet")}
	}
	id := "host.tart-ready"
	if t.Fetched {
		id = "host.tart-downloaded"
	}
	return Need{State: "done", Detail: copy.Say(id, "path", t.Path)}
}

// Github reads GitHub again.
func (h *Real) Github(progress func(detail string)) Need {
	if h.d.Tools == nil {
		return Need{State: "failed", Detail: copy.Say("host.github-unwired")}
	}
	return h.d.Tools.Github(progress)
}

// What service.go wraps, as the TypeScript does without them: no direct address, no Local Network line, no
// Bonjour, a dial made as is, and a TLS key that reads fine.

func (h *Real) DirectAddress() string { return "" }
func (h *Real) Lan() string           { return "" }
func (h *Real) Discover(string)       {}
func (h *Real) Undiscover(string)     {}
func (h *Real) RecheckPerson()        {}
func (h *Real) NewTLSKey() (string, bool) {
	return copy.Say("tls.key-fine"), false
}
func (h *Real) DialDirect(_ string, do func() error, _ func() bool) error { return do() }
