package life

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
)

// A fake plutil: reads the version from the Info.plist it is asked about, as plutil -extract would.
var plistVersion = regexp.MustCompile(`<key>CFBundleShortVersionString</key><string>([^<]*)</string>`)

func plutil(argv []string, _ run.Options) (run.Result, error) {
	b, err := os.ReadFile(argv[len(argv)-1])
	code := 0
	if err != nil {
		code = 1
		return run.Result{Code: &code, Stderr: err.Error()}, nil
	}
	return run.Result{Code: &code, Stdout: plistVersion.FindStringSubmatch(string(b))[1] + "\n"}, nil
}

var tick int

// A Taskbox.app holding version v, as far as the plist is read.
func setVersion(t *testing.T, app, v string) {
	t.Helper()
	p := filepath.Join(app, "Contents", "Info.plist")
	if err := os.WriteFile(p, []byte(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>`+v+`</string></dict></plist>`), 0o644); err != nil {
		t.Fatal(err)
	}
	tick++ // each write has its own time, as the version cache tells a replaced plist by it
	at := time.Now().Add(time.Duration(tick) * time.Second)
	os.Chtimes(p, at, at)
}

func newApp(t *testing.T, v string) string {
	app := filepath.Join(t.TempDir(), "Taskbox.app")
	os.MkdirAll(filepath.Join(app, "Contents"), 0o755)
	setVersion(t, app, v)
	return app
}

type world struct {
	m        *engine.Model
	app      string
	r        *Restarter
	log      []string
	restarts int
}

func newWorld(t *testing.T, version, installed string) *world {
	w := &world{m: &engine.Model{}, app: newApp(t, installed)}
	w.m.Install.State = "installed"
	w.r = NewRestarter(RestartDeps{Run: plutil, App: w.app, Version: version, Model: func() *engine.Model { return w.m },
		Log: func(l string) { w.log = append(w.log, l) }, Restart: func() { w.restarts++ }})
	return w
}

func TestRestartsOnAnUpdatedAppAtTheFirstQuietTurn(t *testing.T) {
	w := newWorld(t, "4.0.0", "4.0.0")
	w.r.Init()
	w.m.Items.Set("j", &engine.Item{State: "running"})
	setVersion(t, w.app, "4.1.0")
	w.r.Turn()
	if w.restarts != 0 || w.r.RestartDue() != "4.1.0" {
		t.Fatalf("restarts %d due %q", w.restarts, w.r.RestartDue())
	}
	w.m.Items.At("j").State = "done"
	w.r.Turn()
	if w.restarts != 1 || !strings.Contains(strings.Join(w.log, "\n"), "the app here is v4.1.0 now, updated from v4.0.0") {
		t.Fatalf("restarts %d log %v", w.restarts, w.log)
	}
}

func TestNothingChangedNoRestartNothingDue(t *testing.T) {
	w := newWorld(t, "4.0.0", "4.0.0")
	w.r.Init()
	w.r.Turn()
	if w.restarts != 0 || w.r.RestartDue() != "" {
		t.Fatalf("restarts %d due %q", w.restarts, w.r.RestartDue())
	}
}

func TestABuildRunFromElsewhereNeverRestarts(t *testing.T) {
	w := newWorld(t, "4.0.0", "3.9.0")
	w.r.Init()
	setVersion(t, w.app, "4.1.0")
	w.r.Turn()
	if w.restarts != 0 || w.r.RestartDue() != "" {
		t.Fatalf("restarts %d due %q", w.restarts, w.r.RestartDue())
	}
}

func TestPartwayThroughSetupItWaitsForNoStepRunning(t *testing.T) {
	w := newWorld(t, "4.0.0", "4.0.0")
	w.r.Init()
	w.m.Install.State = "setting-up"
	w.m.Install.Setup.Step("tailscale").State = "doing"
	setVersion(t, w.app, "4.1.0")
	w.r.Turn()
	if w.restarts != 0 {
		t.Fatal("restarted mid-step")
	}
	w.m.Install.Setup.Step("tailscale").State = "done"
	w.r.Turn()
	if w.restarts != 1 {
		t.Fatalf("restarts %d", w.restarts)
	}
}

func TestNoRestartWhileNotInstalled(t *testing.T) {
	w := newWorld(t, "4.0.0", "4.0.0")
	w.r.Init()
	setVersion(t, w.app, "4.1.0")
	w.m.Install.State = "removing"
	w.r.Turn()
	if w.restarts != 0 || w.r.RestartDue() != "" {
		t.Fatalf("restarts %d due %q", w.restarts, w.r.RestartDue())
	}
}

func TestCheckNowPostsTheNotificationByFullPath(t *testing.T) {
	var seen [][]string
	ok := func(argv []string, _ run.Options) (run.Result, error) {
		seen = append(seen, argv)
		c := 0
		return run.Result{Code: &c}, nil
	}
	r := CheckNow(ok)
	if !r.Ok || string(js.Marshal(r.Obj())) != `{"ok":true,"checking":true}` {
		t.Errorf("%+v", r)
	}
	if len(seen) != 1 || strings.Join(seen[0], " ") != Notifyutil+" -p "+CheckNowName {
		t.Errorf("seen %v", seen)
	}
	failed := func([]string, run.Options) (run.Result, error) {
		c := 1
		return run.Result{Code: &c, Stderr: "no"}, nil
	}
	if f := CheckNow(failed); f.Ok || !strings.Contains(f.Why, "Open Taskbox and try again") {
		t.Errorf("%+v", f)
	}
	killed := func([]string, run.Options) (run.Result, error) { return run.Result{TimedOut: true}, nil }
	if f := CheckNow(killed); f.Ok || !strings.Contains(f.Why, "null") {
		t.Errorf("%+v", f)
	}
}

func TestTheNameMatchesTheOneUpdatesSwiftRegisters(t *testing.T) {
	b, err := os.ReadFile("../../../app/Sources/Updates.swift")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `static let checkNowName = "`+CheckNowName+`"`) {
		t.Error("Updates.swift names another notification")
	}
}

func TestDropOldUpdater(t *testing.T) {
	dir := t.TempDir()
	store := filepath.Join(dir, "app")
	os.MkdirAll(filepath.Join(store, "4.0.0-rc.4.contents"), 0o755)
	marker := filepath.Join(dir, "updating.json")
	os.WriteFile(marker, []byte("{}"), 0o600)
	for i := 0; i < 2; i++ { // and again, with nothing there
		if err := DropOldUpdater(store, marker); err != nil {
			t.Fatal(err)
		}
		for _, p := range []string{store, marker} {
			if _, err := os.Stat(p); err == nil {
				t.Errorf("%s still there", p)
			}
		}
	}
}
