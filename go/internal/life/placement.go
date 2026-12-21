package life

import (
	"os"
	"regexp"

	"github.com/seams-is/taskbox/go/internal/app"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
	"github.com/seams-is/taskbox/go/internal/shell"
)

// A release runs only from Taskbox.app in ~/Applications or /Applications: the pkg places Softnet and the CLI link
// beside that copy, and macOS's background item is one per bundle ID, so a second copy (a build folder, a download)
// would take it over without them. The engine in any other Taskbox.app signed by a team refuses to start. A dev build
// runs anywhere, whoever signed it, as do one signed ad hoc (a test's) and a build run from a checkout.
// shell.BundleOf is shared with the CLI; shell.Misplaced takes no Runner, so the test-friendly one is here.

// InstalledApps are the two places a release runs from: ~/Applications, and /Applications.
func InstalledApps(home string) []string { return []string{app.HomeApp(home), app.SystemApp} }

// OtherBundle is the bundle exe sits in, when it is the engine inside an app other than an installed one; else "".
func OtherBundle(exe, home string) string {
	b := shell.BundleOf(exe)
	if b == "" {
		return ""
	}
	for _, a := range InstalledApps(home) {
		if a == b {
			return ""
		}
	}
	return b
}

// Vanished is why the background process at exe should stop, or "": its app was deleted (launchd would otherwise keep
// a process from a bundle in the Trash), or it isn't a dev build and runs from an app other than the installed ones.
// Once it exits, the app it belongs to registers it again from where it is now.
func Vanished(exe string, dev bool, exists func(string) bool, home string) string {
	if !exists(exe) {
		return copy.Say("placement.vanished", "exe", exe)
	}
	if dev {
		return ""
	}
	if other := OtherBundle(exe, home); other != "" {
		return copy.Say("placement.agent-elsewhere", "app", other)
	}
	return ""
}

var teamRe = regexp.MustCompile(`(?m)^TeamIdentifier=(.+)$`)

// TeamOf is the team that signed a file, "" when it is signed ad hoc or not at all.
func TeamOf(r run.Runner, path string) string {
	res, _ := r([]string{app.Codesign, "-dv", "--verbose=2", path}, run.Options{LimitMs: 30_000, MaxBytes: 64_000})
	m := teamRe.FindStringSubmatch(res.Stdout + "\n" + res.Stderr)
	if m == nil {
		return ""
	}
	if t := js.Trim(m[1]); t != "not set" { // not copy: codesign's own words
		return t
	}
	return ""
}

// Misplaced is why the engine at exe (its real path) must not run, or "" when it may.
func Misplaced(r run.Runner, exe, home string) string {
	other := OtherBundle(exe, home)
	if other == "" || TeamOf(r, exe) == "" {
		return ""
	}
	return copy.Say("placement.elsewhere", "app", other)
}

// Exists is os.Stat's yes, for Vanished.
func Exists(p string) bool { _, err := os.Stat(p); return err == nil }
