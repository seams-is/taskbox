package hostwork

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// The host-work account's client side: what the helper's answers mean, the homes host work could read in, and the
// checks the turn's facts carry. The helper itself is app/Host/main.swift, proved in a macOS VM; nothing here touches
// accounts or launchd.

func eq(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func out(code int, stdout, stderr string) RunOut {
	return RunOut{Exit: Exit{Code: code}, Ok: code == 0, Stdout: stdout, Stderr: stderr}
}

func TestTheHelpersStatus(t *testing.T) {
	eq(t, StatusOf(out(0, "mac-host 401 /Users/mac-host 4.0.0.9\n", "")), State{Ok: true, Account: Account{Name: "mac-host", UID: 401, Home: "/Users/mac-host"}})
	eq(t, StatusOf(out(210, "unreachable\n", "")), State{Check: "host-helper", Why: copy.Say("hostwork.unreachable")})
	eq(t, StatusOf(out(213, "not-started\n", "")), State{Check: "host-start", Why: copy.Say("hostwork.not-started")})
	eq(t, StatusOf(out(211, "error name-taken mac-host\n", "")), State{Check: "host-account", Why: copy.Say("hostwork.name-taken", "name", "mac-host")})
	eq(t, StatusOf(out(211, "error home /Users/mac-host\n", "")), State{Check: "host-account", Why: copy.Say("hostwork.home", "path", "/Users/mac-host")})
	eq(t, StatusOf(out(211, "error dscl create\n", "")), State{Check: "host-account", Why: copy.Say("hostwork.bug", "code", "dscl create")})
	eq(t, StatusOf(out(211, "error no-id\n", "")), State{Check: "host-account", Why: copy.Say("hostwork.no-id")})
	eq(t, StatusOf(out(211, "error old\n", "")), State{Check: "host-account", Why: copy.Say("hostwork.old")})
	for _, c := range []string{"not-bound", "no-binding"} {
		eq(t, StatusOf(out(211, "error "+c+"\n", "")), State{Check: "host-account", Why: copy.Say("hostwork.not-bound")})
	}
	eq(t, StatusOf(out(211, "", "")), State{Check: "host-account", Why: copy.Say("hostwork.bug", "code", "")})
	odd := StatusOf(out(0, "garbage", ""))
	if odd.Ok || odd.Check != "host-account" || odd.Why != copy.Say("hostwork.bug", "code", "0 garbage") {
		t.Errorf("%+v", odd)
	}
	// A client killed by a signal, or any other exit, is a bug to report, with what it said.
	sig := StatusOf(RunOut{Exit: Exit{Signal: "KILL"}, Stderr: "boom\n"})
	eq(t, sig, State{Check: "host-account", Why: copy.Say("hostwork.bug", "code", "-1 boom")})
	eq(t, StatusOf(out(212, "", "")), State{Check: "host-account", Why: copy.Say("hostwork.bug", "code", "212 ")})
}

func TestTheClientIsBesideTheEngineInTheAppOrInTheInstalledApp(t *testing.T) {
	eq(t, Client("/Applications/Taskbox.app/Contents/Helpers/taskbox", "/x"), "/Applications/Taskbox.app/Contents/Helpers/taskbox-host")
	eq(t, Client("/opt/bun/bin/bun", "/Applications/Taskbox.app"), "/Applications/Taskbox.app/Contents/Helpers/taskbox-host")
}

func TestPidLine(t *testing.T) {
	m := PidLine.FindStringSubmatch("\x01taskbox-host pid 4242")
	if m == nil || m[1] != "4242" || PidLine.MatchString("taskbox-host pid 4242") || PidLine.MatchString("\x01taskbox-host pid 42\n") {
		t.Errorf("%v", m)
	}
}

func TestHomesOthersCanOpenAreNamed(t *testing.T) {
	root := t.TempDir()
	for _, c := range []struct {
		n    string
		mode os.FileMode
	}{{"open", 0o755}, {"closed", 0o750}, {"Shared", 0o777}, {"mac-host", 0o755}, {".hidden", 0o755}} {
		os.Mkdir(filepath.Join(root, c.n), 0o700)
		os.Chmod(filepath.Join(root, c.n), c.mode)
	}
	os.Symlink(filepath.Join(root, "open"), filepath.Join(root, "link"))
	os.WriteFile(filepath.Join(root, "file"), nil, 0o755)
	eq(t, OpenHomes(filepath.Join(root, "mac-host"), root), []string{filepath.Join(root, "open")})
	eq(t, OpenHomes("/x", filepath.Join(root, "missing")), []string{})
}

type fakeProcs struct {
	ran []RunOpts
	out []RunOut
}

func (f *fakeProcs) Run(o RunOpts) RunOut {
	f.ran = append(f.ran, o)
	r := f.out[min(len(f.ran)-1, len(f.out)-1)]
	return r
}

func TestHostWorkStateAsksTheHelperAndRefusesAnOpenHome(t *testing.T) {
	p := &fakeProcs{out: []RunOut{out(0, "mac-host 401 /Users/mac-host 4.0.0.9\n", "")}}
	var own string
	h := New(p, "/app/taskbox-host", func(o string) []string { own = o; return nil })
	s := h.State()
	eq(t, s, State{Ok: true, Account: Account{Name: "mac-host", UID: 401, Home: "/Users/mac-host"}})
	eq(t, own, "/Users/mac-host")
	eq(t, p.ran, []RunOpts{{Argv: []string{"/app/taskbox-host", "status"}, Env: SysEnv, TimeoutMs: 60_000}})
	h = New(p, "/app/taskbox-host", func(string) []string { return []string{"/Users/pat", "/Users/sam"} })
	eq(t, h.State(), State{Check: "host-account", Why: copy.Say("hostwork.home-open", "path", "/Users/pat")})
	// A failed status is passed on, and the homes aren't looked at.
	p = &fakeProcs{out: []RunOut{out(210, "unreachable\n", "")}}
	h = New(p, "/c", func(string) []string { t.Error("homes read"); return nil })
	eq(t, h.State().Check, "host-helper")
}

func TestHostWorkRunGoesThroughTheHelper(t *testing.T) {
	p := &fakeProcs{out: []RunOut{out(0, "", "")}}
	h := New(p, "/c", nil)
	eq(t, h.As([]string{"/bin/mkdir", "x"}), []string{"/c", "run", "/bin/mkdir", "x"})
	h.Run([]string{"/usr/bin/tar", "x"}, Files{})
	h.Run([]string{"/usr/bin/tar", "c"}, Files{Stdin: "/in", Stdout: "/out", StdoutMax: 9, TimeoutMs: 5})
	eq(t, p.ran, []RunOpts{
		{Argv: []string{"/c", "run", "/usr/bin/tar", "x"}, Env: SysEnv, TimeoutMs: 600_000},
		{Argv: []string{"/c", "run", "/usr/bin/tar", "c"}, Env: SysEnv, TimeoutMs: 5, Stdin: "/in", Stdout: "/out", StdoutMax: 9},
	})
}

type watchRig struct {
	w      *HostWatch
	logs   [][2]string
	asked  int
	t      int64
	states []State
}

func rig(states ...State) *watchRig {
	r := &watchRig{states: states}
	r.w = NewHostWatch(watcher{r}, func() int64 { return r.t }, func(text, level string) { r.logs = append(r.logs, [2]string{text, level}) })
	return r
}

type watcher struct{ r *watchRig }

func (w watcher) State() State {
	s := w.r.states[min(w.r.asked, len(w.r.states)-1)]
	w.r.asked++
	return s
}

var (
	okState = State{Ok: true, Account: Account{Name: "mac-host", UID: 401, Home: "/Users/mac-host"}}
	off     = State{Check: "host-helper", Why: "off"}
	taken   = State{Check: "host-account", Why: "taken"}
)

func TestAHelperMacOSRefusedToStartHasItsOwnCheck(t *testing.T) {
	r := rig(State{Check: "host-start", Why: "refused"})
	eq(t, r.w.Failing(true), []string{"host-start"})
}

func TestNothingWhenHostJobsArentOffered(t *testing.T) {
	r := rig(off)
	eq(t, r.w.Failing(false), []string{})
	eq(t, r.asked, 0)
}

func TestFailingAskedAgainEveryFewSecondsThenOnceAMinute(t *testing.T) {
	r := rig(off, off, taken, okState, okState)
	eq(t, r.w.Failing(true), []string{"host-helper"})
	eq(t, r.w.Failing(true), []string{"host-helper"})
	eq(t, r.asked, 1)
	r.t = HostFailingEveryMs
	eq(t, r.w.Failing(true), []string{"host-helper"})
	r.t = 2 * HostFailingEveryMs
	eq(t, r.w.Failing(true), []string{"host-account"})
	r.t = 3 * HostFailingEveryMs
	eq(t, r.w.Failing(true), []string{})
	r.t = 3*HostFailingEveryMs + HostEveryMs - 1
	eq(t, r.w.Failing(true), []string{})
	eq(t, r.asked, 4)
	eq(t, r.logs, [][2]string{{"off", "warn"}, {"taken", "warn"}, {copy.Say("hostwork.ready", "name", "mac-host"), "info"}})
	// Not offered any more: forgotten, so offering again asks at once.
	r.w.Failing(false)
	r.w.Failing(true)
	eq(t, r.asked, 5)
}

func TestKeptKeepsTheLastBytesOfLines(t *testing.T) {
	k := NewKept(20)
	for _, l := range []string{"aaaaaaaa", "bbbbbbbb", "cccccccc", "dd"} {
		k.Push(l)
	}
	eq(t, k.Text(), "cccccccc\ndd")
	k = NewKept(3)
	k.Push("a very long line")
	eq(t, k.Text(), "a very long line") // the last line is always kept
}

func TestLinesEndAtLFOrABareCR(t *testing.T) {
	k := NewKept(1 << 20)
	Lines(strings.NewReader("one\r\ntwo\rthree\nfour"), k)
	eq(t, k.Text(), "one\r\ntwo\nthree\nfour") // a CRLF keeps its CR, as proc.ts lines does
}

func TestCopyCappedStopsWritingPastMax(t *testing.T) {
	var w strings.Builder
	over := 0
	passed := CopyCapped(strings.NewReader(strings.Repeat("x", 100)), &w, 50, func() { over++ })
	eq(t, []any{passed, over}, []any{true, 1})
	passed = CopyCapped(strings.NewReader("abc"), &w, 50, func() { over++ })
	eq(t, []any{passed, over, w.String()}, []any{false, 1, "abc"})
}

// RealProcs, with harmless system programs and temp files only: never the helper.
func TestRealProcs(t *testing.T) {
	p := RealProcs{After: func(ms int64, f func()) func() {
		tm := time.AfterFunc(time.Duration(ms)*time.Millisecond, f)
		return func() { tm.Stop() }
	}}
	env := map[string]string{"PATH": "/usr/bin:/bin", "ONLY": "this"}
	r := p.Run(RunOpts{Argv: []string{"/usr/bin/env"}, Env: env})
	got := strings.Split(r.Stdout, "\n")
	slices.Sort(got)
	if !r.Ok || !slices.Equal(got, []string{"ONLY=this", "PATH=/usr/bin:/bin"}) {
		t.Errorf("env %+v", r)
	}
	r = p.Run(RunOpts{Argv: []string{"/bin/sh", "-c", "echo out; echo err >&2; exit 3"}, Env: env})
	eq(t, []any{r.Ok, r.Exit, r.Stdout, r.Stderr}, []any{false, Exit{Code: 3}, "out", "err"})

	dir := t.TempDir()
	in, outf := filepath.Join(dir, "in"), filepath.Join(dir, "out")
	os.WriteFile(in, []byte("hello"), 0o600)
	r = p.Run(RunOpts{Argv: []string{"/bin/cat"}, Env: env, Stdin: in, Stdout: outf})
	b, _ := os.ReadFile(outf)
	st, _ := os.Stat(outf)
	eq(t, []any{r.Ok, string(b), st.Mode().Perm()}, []any{true, "hello", os.FileMode(0o600)})

	// Past its max the child is killed, and the run says over.
	r = p.Run(RunOpts{Argv: []string{"/usr/bin/yes"}, Env: env, Stdout: outf, StdoutMax: 1000, TimeoutMs: 20_000})
	if r.Ok || !r.Over {
		t.Errorf("max %+v", r)
	}
	// Past its time it is killed.
	r = p.Run(RunOpts{Argv: []string{"/bin/sleep", "30"}, Env: env, TimeoutMs: 100})
	eq(t, []any{r.Ok, r.Exit}, []any{false, Exit{Signal: "KILL"}})
	// A program that can't start is a failed run, not a panic.
	r = p.Run(RunOpts{Argv: []string{"/nonexistent/x"}, Env: env})
	if r.Ok || r.Exit.Code != -1 || r.Stderr == "" {
		t.Errorf("missing %+v", r)
	}
}
