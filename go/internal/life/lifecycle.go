package life

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The install's own effects. Taskbox.app updates itself (Sparkle), so none of them updates. Removal ends the work
// here, deletes taskbox's VMs and images when the person chose Remove everything (removedata.go), then the app's
// --remove removes this account's files and keys, and the pkg's root parts with one admin approval.

// Deps is what Lifecycle needs (lifecycle.ts LifecycleDeps). Nil funcs are what TypeScript leaves undefined.
type Deps struct {
	Paths      agent.Paths
	Unregister func() error // the app unregisters its SMAppService agent (UnregisterViaApp)
	Log        agent.Log
	Notify     func(text string)
	Data       *DataDeps                   // Tart, for Remove's VMs and images
	Ending     func() int                  // how many jobs and services are still ending
	Wait       func(ms int64)              // the clock's sleep: without it, Remove doesn't wait for work to end
	GithubKey  interface{ Forget() error } // the GitHub App's key in the login keychain: Remove deletes it
}

// RemovedDataFile is what Remove did with the VMs and images, for the app's --remove to list (app/Sources/Remove.swift),
// which reads it before this folder goes.
func RemovedDataFile(p agent.Paths) string { return filepath.Join(p.Dir, "removed-data.json") }

// Lifecycle is agent.Lifecycle.
type Lifecycle struct{ d Deps }

var _ agent.Lifecycle = (*Lifecycle)(nil)

func New(d Deps) *Lifecycle { return &Lifecycle{d} }

// Plan is what Remove would delete and what stays, with sizes, for its choice (the remove-plan op).
func (l *Lifecycle) Plan() (json.RawMessage, bool) {
	p := Plan{Ours: []Entry{}, NotOurs: []Entry{}, Running: []string{}, Unread: copy.Say("remove.data-unread")}
	if l.d.Data != nil {
		p = PlanOf(*l.d.Data)
	}
	return js.Marshal(p), true
}

func (l *Lifecycle) Handle(e engine.Effect, report func(engine.Event)) error {
	d := l.d
	switch e.Do {
	case "open-setup":
		d.Notify(copy.Say("lifecycle.set-up"))
		return nil
	case "run-removal":
		// The engine's own effects end its jobs and services; Remove goes on once they have.
		if d.Ending != nil && d.Wait != nil {
			for n, said := d.Ending(), 0; n > 0; n = d.Ending() {
				if n != said {
					said = n
					report(engine.Event{Type: "removal-step", Text: copy.Say("remove.data-ending", "n", n)})
				}
				d.Wait(1_000)
			}
		}
		if d.Data != nil {
			r := RemoveData(*d.Data, e.Everything, func(text string) { report(engine.Event{Type: "removal-step", Text: text}) })
			if err := os.WriteFile(RemovedDataFile(d.Paths), js.Marshal(r), 0o600); err != nil {
				return err
			}
			if len(r.Deleted) > 0 {
				names := ""
				for i, x := range r.Deleted {
					if i > 0 {
						names += ", "
					}
					names += x.Name
				}
				d.Log(copy.Say("lifecycle.removed-data", "n", len(r.Deleted), "names", names), "", nil)
			}
			for _, x := range r.Left {
				d.Log(copy.Say("lifecycle.not-removed-data", "name", x.Name, "why", x.Why), "error", nil)
			}
		}
		// The App's key goes with taskbox; the App itself stays on GitHub, and Remove names the page that deletes it.
		if d.GithubKey != nil {
			if err := d.GithubKey.Forget(); err != nil {
				d.Log(copy.Say("lifecycle.github-key-left", "why", err.Error()), "error", nil)
			}
		}
		report(engine.Event{Type: "removal-done"})
		return nil
	case "unregister-agent":
		return d.Unregister()
	case "delete-own-files":
		if err := os.RemoveAll(d.Paths.Items); err != nil {
			return err
		}
		if err := os.Remove(d.Paths.Binding); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	d.Log(copy.Say("lifecycle.no-handler", "effect", e.Do), "bug", nil)
	return nil
}
