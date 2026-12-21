package life

import (
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/seams-is/taskbox/go/internal/app"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
	"github.com/seams-is/taskbox/go/internal/shell"
	"strings"
)

// codesign -dv as it answers for a file signed by team ("" ad hoc), and the paths it was asked about.
func signedBy(team string) (run.Runner, *[]string) {
	asked := &[]string{}
	r := func(argv []string, _ run.Options) (run.Result, error) {
		*asked = append(*asked, argv[len(argv)-1])
		c := 0
		who := "Signature=adhoc\nTeamIdentifier=not set"
		if team != "" {
			who = "Authority=Developer ID Application: Pat (" + team + ")\nTeamIdentifier=" + team
		}
		return run.Result{Code: &c, Stderr: "Executable=" + argv[len(argv)-1] + "\n" + who + "\n"}, nil
	}
	return r, asked
}

const stray = "/Volumes/Work/taskbox/app/build/Taskbox.app/Contents/Helpers/taskbox"

func TestAReleaseCopyOutsideBothApplicationsFoldersRefuses(t *testing.T) {
	r, _ := signedBy("ABCDE12345")
	why := Misplaced(r, stray, "/Users/sam")
	for _, s := range []string{"/Volumes/Work/taskbox/app/build/Taskbox.app", "/Applications or ~/Applications", "install taskbox from its pkg"} {
		if !strings.Contains(why, s) {
			t.Errorf("%q lacks %q", why, s)
		}
	}
	// Another account's ~/Applications isn't this account's.
	if w := Misplaced(r, "/Users/pat/Applications/Taskbox.app/Contents/Helpers/taskbox", "/Users/sam"); !strings.Contains(w, "/Users/pat/Applications/Taskbox.app") {
		t.Errorf("%q", w)
	}
}

func TestTheInstalledCopyRunsAndCodesignIsntAsked(t *testing.T) {
	r, asked := signedBy("ABCDE12345")
	for _, exe := range []string{app.SystemApp + "/Contents/Helpers/taskbox", "/Users/sam/Applications/Taskbox.app/Contents/Helpers/taskbox"} {
		if w := Misplaced(r, exe, "/Users/sam"); w != "" {
			t.Errorf("%s: %q", exe, w)
		}
	}
	if len(*asked) != 0 {
		t.Errorf("asked %v", *asked)
	}
}

func TestTheInstalledAppIsTheOneInHomeWhenItsThereElseApplications(t *testing.T) {
	eq(t, InstalledApps("/Users/sam"), []string{"/Users/sam/Applications/Taskbox.app", "/Applications/Taskbox.app"})
	eq(t, app.Installed("/Users/sam", func(p string) bool { return p == app.HomeApp("/Users/sam") }), "/Users/sam/Applications/Taskbox.app")
	eq(t, app.Installed("/Users/sam", func(string) bool { return false }), app.SystemApp)
}

func TestAnAdHocBuildRunsFromAnywhere(t *testing.T) {
	r, _ := signedBy("")
	eq(t, Misplaced(r, stray, "/Users/sam"), "")
}

func TestBunInACheckoutIsntAnAppCopy(t *testing.T) {
	r, asked := signedBy("ABCDE12345")
	eq(t, Misplaced(r, "/opt/homebrew/bin/bun", "/Users/sam"), "")
	eq(t, Misplaced(r, "/tmp/out/engine", "/Users/sam"), "")
	eq(t, len(*asked), 0)
	eq(t, OtherBundle("/Applications/Taskbox.app/Contents/MacOS/Taskbox", "/Users/sam"), "")
	eq(t, OtherBundle("/Volumes/x/Taskbox copy.app/Contents/Helpers/taskbox", "/Users/sam"), "/Volumes/x/Taskbox copy.app")
}

// Real codesign, ad hoc on a copy in a temp folder: no identity, no keychain.
func TestCodesignsWordOnAnAdHocFileIsNoTeam(t *testing.T) {
	f := filepath.Join(t.TempDir(), "adhoc")
	src, err := os.Open("/usr/bin/true")
	if err != nil {
		t.Skip("no /usr/bin/true")
	}
	dst, _ := os.OpenFile(f, os.O_CREATE|os.O_WRONLY, 0o755)
	io.Copy(dst, src)
	dst.Close()
	src.Close()
	res, _ := run.Real([]string{app.Codesign, "--force", "--sign", "-", f}, run.Options{LimitMs: 30_000, MaxBytes: 64_000})
	if !res.Ok() {
		t.Skip("codesign can't sign here: " + res.Stderr)
	}
	eq(t, TeamOf(run.Real, f), "")
}

func TestTheTeamIsRead(t *testing.T) {
	r, _ := signedBy("ABCDE12345")
	eq(t, TeamOf(r, "/x"), "ABCDE12345")
}

func TestTheBackgroundProcessNoticesItsAppIsGone(t *testing.T) {
	installed := app.SystemApp + "/Contents/Helpers/taskbox"
	all := func(string) bool { return true }
	none := func(string) bool { return false }
	home := "/Users/sam"
	// Its file deleted (the app in an emptied Trash): it stops, saying so.
	if w := Vanished(installed, false, none, home); !strings.Contains(w, "is gone") {
		t.Errorf("%q", w)
	}
	if w := Vanished("/Volumes/Work/x/app/build.noindex/Taskbox Dev.app/Contents/Helpers/taskbox", true, none, home); !strings.Contains(w, "is gone") {
		t.Errorf("%q", w)
	}
	// A release-identity agent outside both Applications folders stops; the installed one, a dev build and bun run on.
	w := Vanished(stray, false, all, home)
	if !strings.Contains(w, "/Applications or ~/Applications") || !strings.Contains(w, shell.BundleOf(stray)) {
		t.Errorf("%q", w)
	}
	eq(t, Vanished(installed, false, all, home), "")
	eq(t, Vanished("/Users/sam/Applications/Taskbox.app/Contents/Helpers/taskbox", false, all, home), "")
	eq(t, Vanished(stray, true, all, home), "")
	eq(t, Vanished("/opt/homebrew/bin/bun", false, all, home), "")
	eq(t, shell.BundleOf(stray), "/Volumes/Work/taskbox/app/build/Taskbox.app")
}

func TestBunInACheckoutIsTheInstalledIdentity(t *testing.T) {
	eq(t, Label(), "is.seams.taskbox.agent")
}

func TestUnregisterViaApp(t *testing.T) {
	var logs [][2]string
	log := func(m, lv string, _ js.Obj) { logs = append(logs, [2]string{m, lv}) }
	var seen [][]string
	fail := func(argv []string, _ run.Options) (run.Result, error) {
		seen = append(seen, argv)
		c := 1
		return run.Result{Code: &c, Stderr: " nope "}, nil
	}
	UnregisterViaApp(fail, t.TempDir(), log)
	if len(seen) != 1 || strings.Join(seen[0], " ")[:len("/usr/bin/open -n -g -j ")] != "/usr/bin/open -n -g -j " || seen[0][len(seen[0])-1] != "--remove" {
		t.Errorf("seen %v", seen)
	}
	if len(logs) != 1 || logs[0][1] != "error" || !strings.Contains(logs[0][0], "nope") {
		t.Errorf("logs %v", logs)
	}
	logs = nil
	UnregisterViaApp(fail, filepath.Join(t.TempDir(), "gone.app"), log)
	if len(seen) != 1 || len(logs) != 1 || logs[0][1] != "" {
		t.Errorf("seen %v logs %v", seen, logs)
	}
}
