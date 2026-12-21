package life

import (
	"os"
	"path/filepath"
	"strconv"
	"sync"

	"github.com/seams-is/taskbox/go/internal/app"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
)

// Taskbox.app updates itself with Sparkle. The background process runs from inside the app, so once the app here holds
// a new version this one restarts on it at the first turn no work runs, never cutting a job; launchd then starts it
// from the app as it now is. A pkg installed over a running taskbox is the same. taskbox update, here or asked by a
// paired Mac, has the app's Sparkle check now.

// CheckNowName is the Darwin notification Updates.swift listens for. Anyone may post it: it only makes Sparkle check now.
const CheckNowName = "is.seams.taskbox.check-for-updates"

// Notifyutil posts it.
const Notifyutil = "/usr/bin/notifyutil"

// RestartDeps is what the restarter reads and does.
type RestartDeps struct {
	Run     run.Runner
	App     string // Taskbox.app
	Version string // the running engine's
	Model   func() *engine.Model
	Log     func(line string)
	Restart func() // stop cleanly and exit: launchd starts the agent again, from the app as it now is
}

// Restarter restarts the agent onto the app's new version once no work runs.
type Restarter struct {
	d       RestartDeps
	mu      sync.Mutex
	fromApp bool   // the app here was this agent's version when it started: it runs from that app
	due     string // the version the app here holds now, when it isn't this agent's
}

func NewRestarter(d RestartDeps) *Restarter { return &Restarter{d: d} }

func (r *Restarter) installed() string {
	return app.VersionIn(r.d.Run, filepath.Join(r.d.App, "Contents"))
}

// Init notes whether this agent runs from the app here.
func (r *Restarter) Init() {
	v := r.installed()
	r.mu.Lock()
	r.fromApp = v == r.d.Version
	r.mu.Unlock()
}

// Turn runs each turn, and only for an agent that started as the app here's version: a build run from elsewhere never
// restarts for it. Partway through setup it waits for no step to be running.
func (r *Restarter) Turn() {
	m := r.d.Model()
	r.mu.Lock()
	if !r.fromApp || !(m.Install.State == "installed" || m.Install.State == "setting-up") {
		r.due = ""
		r.mu.Unlock()
		return
	}
	r.mu.Unlock()
	v := r.installed()
	r.mu.Lock()
	r.due = ""
	if v != "" && v != r.d.Version {
		r.due = v
	}
	due := r.due
	r.mu.Unlock()
	if due == "" || !quiet(m) {
		return
	}
	r.d.Log(copy.Say("update.restarting", "version", due, "from", r.d.Version))
	r.d.Restart()
}

// RestartDue is the version this agent restarts on once no work runs, if the app here was updated; "" when none.
func (r *Restarter) RestartDue() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.due
}

// quiet is the moment a restart may follow: no work runs, and no setup step is being done right now.
func quiet(m *engine.Model) bool {
	if !engine.Idle(m) {
		return false
	}
	if m.Install.State == "setting-up" {
		for _, s := range m.Install.Setup {
			if s.State == "doing" {
				return false
			}
		}
	}
	return true
}

// CheckResult is what taskbox update answers: Sparkle is checking, or why it can't.
type CheckResult struct {
	Ok  bool
	Why string
}

// Obj is the answer as the agent sends it: {ok: true, checking: true} or {ok: false, why}.
func (c CheckResult) Obj() js.Obj {
	if c.Ok {
		return js.Obj{{K: "ok", V: true}, {K: "checking", V: true}}
	}
	return js.Obj{{K: "ok", V: false}, {K: "why", V: c.Why}}
}

// CheckNow is taskbox update: the app's Sparkle checks now, and installs a newer release at once.
func CheckNow(r run.Runner) CheckResult {
	res, err := r([]string{Notifyutil, "-p", CheckNowName}, run.Options{LimitMs: 10_000, MaxBytes: 4_096})
	if err == nil && res.Ok() {
		return CheckResult{Ok: true}
	}
	why := js.Slice(js.Trim(res.Stderr), 120)
	if err != nil {
		why = js.Slice(js.Trim(err.Error()), 120)
	}
	if why == "" {
		why = copy.Say("words.exit", "code", exitText(res))
	}
	return CheckResult{Why: copy.Say("update.check-not-passed", "why", why)}
}

// exitText is a run's exit code as JavaScript prints it: a number, or null when it was killed.
func exitText(r run.Result) string {
	if r.Code == nil {
		return "null"
	}
	return strconv.Itoa(*r.Code)
}

// DropOldUpdater removes what taskbox's own updater kept, up to v4.0.0-rc.5: its staged and kept copies of the app,
// its state and its marker. Gone at the first start of a version Sparkle updates.
func DropOldUpdater(store, marker string) error {
	if err := os.RemoveAll(store); err != nil {
		return err
	}
	if err := os.Remove(marker); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
