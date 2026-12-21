// Package hostwork is the host-work account, `<mac>-host`, and the one way into it: taskbox-host, the helper
// Taskbox.app registers with SMAppService and the person allows once in Login Items (app/Host/main.swift). The helper
// makes the account, standard, hidden and with no password, and runs a command there with the caller's own stdio. Host
// jobs never run in taskbox's account: when the helper can't be reached, or the account can't be used, they wait.
package hostwork

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The client's own exit codes (app/Host/main.swift), above any a job returns through it.
const (
	Unreachable = 210
	Refused     = 211
	Broken      = 212
	NotStarted  = 213
)

// PidLine is the first stderr line a run's client writes: the job's process group, for the memory watch.
var PidLine = regexp.MustCompile(`^\x01taskbox-host pid (\d+)$`)

// Account is the host-work account.
type Account struct {
	Name string
	UID  int
	Home string
}

// The checks host work adds to the turn's facts.
const (
	CheckHelper  = "host-helper"
	CheckStart   = "host-start"
	CheckAccount = "host-account"
)

// State is the account, or the check that failed and why. Check is one of the Check constants.
type State struct {
	Ok      bool
	Account Account
	Check   string
	Why     string
}

func failed(check, why string) State { return State{Check: check, Why: why} }

// SysEnv is all a helper run gets of an environment.
var SysEnv = map[string]string{"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"}

// Client is the helper's client, beside the engine in the app (Contents/Helpers), or in the installed app when the
// engine runs from a checkout.
func Client(execPath, app string) string {
	if filepath.Base(filepath.Dir(execPath)) == "Helpers" {
		return filepath.Join(filepath.Dir(execPath), "taskbox-host")
	}
	return filepath.Join(app, "Contents", "Helpers", "taskbox-host")
}

// RefusalText is what the helper's refusal means, and what to do. Codes are the helper's own (app/Host/main.swift refuse).
func RefusalText(code, detail string) (check, why string) {
	switch code {
	case "name-taken":
		return CheckAccount, copy.Say("hostwork.name-taken", "name", detail)
	case "no-id":
		return CheckAccount, copy.Say("hostwork.no-id")
	case "home":
		return CheckAccount, copy.Say("hostwork.home", "path", detail)
	case "old":
		return CheckAccount, copy.Say("hostwork.old")
	case "not-bound", "no-binding":
		return CheckAccount, copy.Say("hostwork.not-bound")
	}
	var parts []string
	for _, s := range []string{code, detail} {
		if s != "" {
			parts = append(parts, s)
		}
	}
	return CheckAccount, copy.Say("hostwork.bug", "code", strings.Join(parts, " "))
}

var statusRe = regexp.MustCompile(`^(\S+) (\d+) (/\S+) \S+$`)

// StatusOf reads `taskbox-host status`: "NAME UID HOME VERSION", "unreachable", "not-started", or "error CODE DETAIL".
func StatusOf(r RunOut) State {
	exit := r.Exit.Code
	if r.Exit.Signal != "" {
		exit = -1
	}
	switch exit {
	case Unreachable:
		return failed(CheckHelper, copy.Say("hostwork.unreachable"))
	case NotStarted:
		return failed(CheckStart, copy.Say("hostwork.not-started"))
	}
	out := js.Trim(r.Stdout)
	if exit == Refused {
		parts := strings.Split(out, " ")
		code, rest := "", ""
		if len(parts) > 1 {
			code = parts[1]
			rest = strings.Join(parts[2:], " ")
		}
		return failed(RefusalText(code, rest))
	}
	m := statusRe.FindStringSubmatch(out)
	if exit != 0 || m == nil {
		seen := r.Stderr
		if seen == "" {
			seen = out
		}
		return failed(CheckAccount, copy.Say("hostwork.bug", "code", fmt.Sprintf("%d %s", exit, js.Slice(js.Trim(seen), 120))))
	}
	uid, _ := strconv.Atoi(m[2])
	return State{Ok: true, Account: Account{Name: m[1], UID: uid, Home: m[3]}}
}

// OpenHomes are the home folders other accounts may open (o+x) in root (/Users), the host-work account's own left
// out: host work could read in them.
func OpenHomes(own, root string) []string {
	names, err := os.ReadDir(root)
	if err != nil {
		return []string{}
	}
	out := []string{}
	for _, n := range names {
		if n.Name() == "Shared" || strings.HasPrefix(n.Name(), ".") {
			continue
		}
		p := filepath.Join(root, n.Name())
		if p == own {
			continue
		}
		var s syscall.Stat_t
		if syscall.Lstat(p, &s) != nil || s.Mode&syscall.S_IFMT != syscall.S_IFDIR || s.Mode&0o001 == 0 {
			continue
		}
		out = append(out, p)
	}
	return out
}

// UserHomes is OpenHomes in /Users.
func UserHomes(own string) []string { return OpenHomes(own, "/Users") }

// HostWork runs commands as host work, through the helper.
type HostWork struct {
	procs  Procs
	Client string
	homes  func(own string) []string
}

// New makes one; homes nil is UserHomes.
func New(procs Procs, client string, homes func(own string) []string) *HostWork {
	if homes == nil {
		homes = UserHomes
	}
	return &HostWork{procs: procs, Client: client, homes: homes}
}

// As is argv, run as host work in its home, through the helper.
func (h *HostWork) As(argv []string) []string {
	return append([]string{h.Client, "run"}, argv...)
}

// State is the account, made by the helper if it is missing, or why host work can't run now.
func (h *HostWork) State() State {
	r := h.procs.Run(RunOpts{Argv: []string{h.Client, "status"}, Env: SysEnv, TimeoutMs: 60_000})
	s := StatusOf(r)
	if !s.Ok {
		return s
	}
	if open := h.homes(s.Account.Home); len(open) > 0 {
		return failed(CheckAccount, copy.Say("hostwork.home-open", "path", open[0]))
	}
	return s
}

// Files are what a Run may read stdin from and write stdout to.
type Files struct {
	Stdin     string // a file streamed in
	Stdout    string // stdout goes straight to this file
	StdoutMax int64  // past it the run is killed and says Over; 0: no limit
	TimeoutMs int64  // 0: 10 minutes
}

// Run runs argv as host work and waits: one of the steps around a job (make its folder, unpack, pack, wipe).
func (h *HostWork) Run(argv []string, f Files) RunOut {
	t := f.TimeoutMs
	if t == 0 {
		t = 10 * 60_000
	}
	return h.procs.Run(RunOpts{Argv: h.As(argv), Env: SysEnv, TimeoutMs: t, Stdin: f.Stdin, Stdout: f.Stdout, StdoutMax: f.StdoutMax})
}

// Host work's checks for the turn's facts are asked every few seconds while one fails, so turning Taskbox on in Login
// Items shows at once, and once a minute while all is well. Each change of why is logged once.
const (
	HostEveryMs        = 60_000
	HostFailingEveryMs = 5_000
)

// Watcher is what a HostWatch asks (HostWork.State).
type Watcher interface{ State() State }

// HostWatch keeps the last answer for the turn's facts.
type HostWatch struct {
	host Watcher
	now  func() int64
	log  func(text, level string)
	mu   sync.Mutex
	last *struct {
		at int64
		s  State
	}
}

func NewHostWatch(host Watcher, now func() int64, log func(text, level string)) *HostWatch {
	return &HostWatch{host: host, now: now, log: log}
}

// Failing is the checks that fail, when host jobs are offered here.
func (w *HostWatch) Failing(offered bool) []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !offered {
		w.last = nil
		return []string{}
	}
	every := int64(HostFailingEveryMs)
	if w.last != nil && w.last.s.Ok {
		every = HostEveryMs
	}
	if w.last == nil || w.now()-w.last.at >= every {
		s := w.host.State()
		var was *State
		if w.last != nil {
			was = &w.last.s
		}
		if !s.Ok && (was == nil || was.Ok || was.Why != s.Why) {
			w.log(s.Why, "warn")
		}
		if s.Ok && (was == nil || !was.Ok || was.Account.Name != s.Account.Name) {
			w.log(copy.Say("hostwork.ready", "name", s.Account.Name), "info")
		}
		w.last = &struct {
			at int64
			s  State
		}{w.now(), s}
	}
	if w.last.s.Ok {
		return []string{}
	}
	return []string{w.last.s.Check}
}
