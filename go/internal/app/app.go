// Package app is Taskbox.app as the background process sees it (update/app.ts): where it is, and which version it
// holds. Apple's own tools by full path, read only. Sparkle, inside the app, replaces it with a new release.
package app

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
	"github.com/seams-is/taskbox/go/internal/security"
)

// SystemApp and HomeApp are the two places a release runs from: ~/Applications for a standard account (or one that
// keeps Taskbox there already), else /Applications.
const SystemApp = "/Applications/Taskbox.app"

func HomeApp(home string) string { return filepath.Join(home, "Applications", "Taskbox.app") }

// Installed is the installed app: the copy in ~/Applications when there is one, else the one in /Applications.
func Installed(home string, exists func(string) bool) string {
	if exists(HomeApp(home)) {
		return HomeApp(home)
	}
	return SystemApp
}

const (
	Plutil   = "/usr/bin/plutil"
	Codesign = "/usr/bin/codesign"
)

var (
	versionsMu sync.Mutex
	versions   = map[string][2]string{} // plist: stamp, version
	versionRe  = regexp.MustCompile(`^[0-9][0-9A-Za-z.-]{0,40}$`)
)

// VersionIn is the version a Contents folder holds, from its Info.plist, or "". Asked every turn, so plutil runs
// only when the plist's file has changed (a Sparkle update replaces it).
func VersionIn(r run.Runner, contents string) string {
	plist := filepath.Join(contents, "Info.plist")
	st, err := os.Stat(plist)
	if err != nil {
		return ""
	}
	sys, _ := st.Sys().(*syscall.Stat_t)
	ino := uint64(0)
	if sys != nil {
		ino = sys.Ino
	}
	stamp := fmt.Sprintf("%d:%d:%d", ino, st.Size(), st.ModTime().UnixNano())
	versionsMu.Lock()
	kept, ok := versions[plist]
	versionsMu.Unlock()
	if ok && kept[0] == stamp {
		return kept[1]
	}
	res, err := r([]string{Plutil, "-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist}, run.Options{LimitMs: 10_000, MaxBytes: 4_096})
	v := strings.TrimSpace(res.Stdout)
	if err != nil || !res.Ok() || !versionRe.MatchString(v) {
		return ""
	}
	versionsMu.Lock()
	versions[plist] = [2]string{stamp, v}
	versionsMu.Unlock()
	return v
}

// Team is the Developer ID team that signs taskbox's releases.
const Team = security.Team

// ReleaseRequirement is what the agent asks of the app it takes this Mac's person key from: Taskbox, signed with a
// Developer ID certificate from Apple for taskbox's team, and whole. Not copy: codesign's requirement language.
const ReleaseRequirement = `anchor apple generic and identifier "is.seams.taskbox" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "` + Team + `"`

// Trust is "release" or "stand-in": the dev build's app holds a stand-in key, so it is said explicitly and nothing
// is checked.
type Trust string

const (
	Release Trust = "release"
	StandIn Trust = "stand-in"
)

// Problem is why the app at path isn't the release, signed by taskbox's team; "" when it is (or is the dev build's).
func Problem(r run.Runner, path string, trust Trust) string {
	if trust == StandIn {
		return ""
	}
	if path == "" {
		return copy.Say("key.no-app")
	}
	res, err := r([]string{Codesign, "--verify", "--strict", "-R", "=" + ReleaseRequirement, path}, run.Options{LimitMs: 60_000, MaxBytes: 16_000})
	if err != nil {
		res = run.Result{Stderr: err.Error()}
		c := -1
		res.Code = &c
	}
	if res.Ok() {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(res.Stderr), "\n")
	if last := js.Slice(lines[len(lines)-1], 200); last != "" {
		return last
	}
	code := "null"
	if res.Code != nil {
		code = fmt.Sprint(*res.Code)
	}
	return "codesign exit " + code // not copy: codesign's own words
}
