package life

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// Remove everything deletes only what is provably taskbox's in ~/.tart, with a fake Tart in a made-up home: VMs by
// taskbox's names (now and in v2 and v3), images of the repositories versions.json pins (by digest now, by :latest
// before v4.0.0-rc.6). The person's VMs and images are never touched. Keep my data deletes nothing and lists what stays.

func pinned(t *testing.T, part string) string {
	for _, p := range Pinned() {
		if strings.Contains(p, part) {
			return p
		}
	}
	t.Fatal("no pinned image " + part)
	return ""
}

type fakeTart struct {
	home   string
	listed []VM
	calls  []string
	refuse []string
	unread bool
}

// A made-up ~/.tart holding each VM and image, and a Tart that lists, stops and deletes them, as Tart does.
func newTart(t *testing.T, names []VM) *fakeTart {
	f := &fakeTart{home: t.TempDir(), listed: slices.Clone(names)}
	for _, n := range names {
		dir := PathOf(f.home, n.Name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "disk.img"), make([]byte, 64*1024), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func (f *fakeTart) List() ([]VM, error) {
	if f.unread {
		return nil, errors.New("tart list failed")
	}
	return slices.Clone(f.listed), nil
}
func (f *fakeTart) Stop(n string) error { f.calls = append(f.calls, "stop "+n); return nil }
func (f *fakeTart) Delete(n string) (Out, error) {
	f.calls = append(f.calls, "delete "+n)
	if slices.Contains(f.refuse, n) {
		return Out{Stderr: n + " is busy"}, nil
	}
	f.listed = slices.DeleteFunc(f.listed, func(v VM) bool { return v.Name == n })
	os.RemoveAll(PathOf(f.home, n))
	return Out{Ok: true}, nil
}
func (f *fakeTart) deps(wait func(int64)) DataDeps {
	if wait == nil {
		wait = func(int64) {}
	}
	return DataDeps{Tart: f, TartHome: f.home, Free: func() (int64, bool) { return 0, true }, Wait: wait}
}
func (f *fakeTart) has(call string) bool { return slices.Contains(f.calls, call) }

func mine(t *testing.T) []VM {
	ubuntu, macos := pinned(t, "/ubuntu@"), pinned(t, "/macos-tahoe-base@")
	return []VM{
		{Name: "tb-j1", Running: true},
		{Name: "tb-warm-1a2b3c4d"},
		{Name: "job-j_abcdefgh"},                       // v3's job VM
		{Name: "base-macos-0123456789ab-0123456789ab"}, // v3's tool base
		{Name: "job-m3x9k2ab-1a2b3c"},                  // v2's job VM
		{Name: ubuntu},
		{Name: macos},
		{Name: "ghcr.io/cirruslabs/ubuntu:latest"}, // pulled by tag before v4.0.0-rc.6
		{Name: "ghcr.io/cirruslabs/macos-tahoe-base:latest"},
		{Name: "ghcr.io/cirruslabs/macos-tahoe-xcode:latest"},
		{Name: "ghcr.io/cirruslabs/ubuntu@sha256:" + strings.Repeat("1", 64)}, // a digest an older versions.json pinned
	}
}

var theirs = []VM{
	{Name: "my-dev-vm"},
	{Name: "tb"},
	{Name: "job-anything"},
	{Name: "ghcr.io/cirruslabs/macos-sequoia-base:latest"},
	{Name: "ghcr.io/cirruslabs/ubuntu-runner:latest"},
	{Name: "ghcr.io/acme/tool@sha256:" + strings.Repeat("a", 64)},
	{Name: "ghcr.io/cirruslabs/ubuntu"}, // a local VM someone named so: no tag, not an image
}

func names(es []Entry) []string {
	out := []string{}
	for _, e := range es {
		out = append(out, e.Name)
	}
	slices.Sort(out)
	return out
}
func vmNames(vs []VM) []string {
	out := []string{}
	for _, v := range vs {
		out = append(out, v.Name)
	}
	slices.Sort(out)
	return out
}
func eq(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestTaskboxVM(t *testing.T) {
	for _, n := range []string{"tb-j1", "tb-warm-1a2b3c4d", "job-j_abcdefgh", "base-linux-0123456789ab-0123456789ab", "job-m3x9k2ab-1a2b3c"} {
		if !TaskboxVM(n) {
			t.Errorf("%s should be taskbox's", n)
		}
	}
	for _, n := range []string{"tb", "my-vm", "job-anything", "job-j_ABCDEFGH", "base-macos-xyz", "tb-../x"} {
		if TaskboxVM(n) {
			t.Errorf("%s should not be taskbox's", n)
		}
	}
}

func TestClassifyImagesAndVMs(t *testing.T) {
	m := mine(t)
	f := newTart(t, append(slices.Clone(m), theirs...))
	p := Classify(f.listed, f.home)
	eq(t, names(p.Ours), vmNames(m))
	eq(t, names(p.NotOurs), vmNames(theirs))
	eq(t, p.Running, []string{"tb-j1"})
	for _, e := range p.Ours {
		if e.Name == "tb-j1" && (e.Path != filepath.Join(f.home, "vms", "tb-j1") || e.Bytes == nil) {
			t.Errorf("tb-j1: %+v", e)
		}
		if e.Name == pinned(t, "/ubuntu@") {
			at := strings.Index(e.Name, "@")
			if e.Path != filepath.Join(f.home, "cache", "OCIs", e.Name[:at], e.Name[at+1:]) {
				t.Errorf("ubuntu path %s", e.Path)
			}
		}
	}
}

func TestAnUpgradedMacsLatestImagesGoWithThePinnedOnes(t *testing.T) {
	macos := pinned(t, "/macos-tahoe-base@")
	tag := macos[:strings.Index(macos, "@")] + ":latest"
	p := Classify([]VM{{Name: macos}, {Name: tag}}, t.TempDir())
	eq(t, names(p.Ours), vmNames([]VM{{Name: macos}, {Name: tag}}))
	for _, e := range p.Ours {
		if e.Name == tag && !strings.HasSuffix(e.Path, filepath.Join("cache", "OCIs", "ghcr.io", "cirruslabs", "macos-tahoe-base", "latest")) {
			t.Errorf("path %s", e.Path)
		}
	}
	eq(t, len(p.NotOurs), 0)
}

func TestRemoveEverything(t *testing.T) {
	m := mine(t)
	f := newTart(t, append(slices.Clone(m), theirs...))
	var steps []string
	r := RemoveData(f.deps(nil), true, func(s string) { steps = append(steps, s) })
	eq(t, names(r.Deleted), vmNames(m))
	eq(t, len(r.Left), 0)
	if slices.Index(f.calls, "stop tb-j1") > slices.Index(f.calls, "delete tb-j1") || !f.has("stop tb-j1") {
		t.Errorf("calls %v", f.calls)
	}
	for _, n := range theirs {
		if f.has("stop "+n.Name) || f.has("delete "+n.Name) {
			t.Errorf("touched %s", n.Name)
		}
	}
	eq(t, vmNames(f.listed), vmNames(theirs))
	eq(t, len(steps), len(m))
	if !regexp.MustCompile(`^deleting taskbox's VMs and images: 1 of ` + strconv.Itoa(len(m)) + ` \(\d+ (KB|MB)\)$`).MatchString(steps[0]) {
		t.Errorf("step %q", steps[0])
	}
}

func TestKeepMyData(t *testing.T) {
	m := mine(t)
	f := newTart(t, append(slices.Clone(m), theirs...))
	r := RemoveData(f.deps(nil), false, func(string) {})
	eq(t, f.calls, []string(nil))
	if r.Everything || len(r.Deleted) != 0 || len(r.Left) != 0 || len(r.Ours) != len(m) {
		t.Errorf("%+v", r)
	}
}

func TestOneTartWontDeleteIsLeftAfterOneMoreTry(t *testing.T) {
	f := newTart(t, mine(t))
	f.refuse = []string{"tb-warm-1a2b3c4d"}
	var waited []int64
	r := RemoveData(f.deps(func(ms int64) { waited = append(waited, ms) }), true, func(string) {})
	if len(r.Left) != 1 || r.Left[0].Name != "tb-warm-1a2b3c4d" || r.Left[0].Why != "tb-warm-1a2b3c4d is busy" {
		t.Errorf("left %+v", r.Left)
	}
	n := 0
	for _, c := range f.calls {
		if c == "delete tb-warm-1a2b3c4d" {
			n++
		}
	}
	eq(t, n, 2)
	eq(t, waited, []int64{5_000})
}

func TestTartsListUnreadDeletesNothing(t *testing.T) {
	f := newTart(t, mine(t))
	f.unread = true
	r := RemoveData(f.deps(nil), true, func(string) {})
	eq(t, f.calls, []string(nil))
	if !strings.Contains(r.Unread, "nothing in ~/.tart was deleted") {
		t.Errorf("unread %q", r.Unread)
	}
}

// What the app's --remove reads: the TypeScript's JSON.stringify, key for key.
func TestReportJSONKeysAndOrder(t *testing.T) {
	f := newTart(t, nil)
	f.unread = true
	got := string(js.Marshal(RemoveData(f.deps(nil), true, func(string) {})))
	want := `{"ours":[],"notOurs":[],"running":[],"unread":` + string(js.Marshal(copy.Say("remove.data-unread"))) + `,"everything":true,"deleted":[],"left":[]}`
	eq(t, got, want)

	b := int64(4096)
	free := int64(8192)
	r := Report{Plan: Plan{Ours: []Entry{{Name: "tb-a", Path: "/p", Bytes: &b}}, NotOurs: []Entry{{Name: "x", Path: "/q"}}, Running: []string{}},
		Everything: true, Deleted: []Entry{}, Left: []Entry{{Name: "tb-a", Path: "/p", Bytes: &b, Why: "busy"}}, Freed: &free}
	eq(t, string(js.Marshal(r)), `{"ours":[{"name":"tb-a","path":"/p","bytes":4096}],"notOurs":[{"name":"x","path":"/q"}],"running":[],"everything":true,"deleted":[],"left":[{"name":"tb-a","path":"/p","bytes":4096,"why":"busy"}],"freed":8192}`)
}

func TestSizeText(t *testing.T) {
	eq(t, SizeText(1), copy.Say("unit.mb", "n", 1))
	eq(t, SizeText(300<<20), "300 MB")
	eq(t, SizeText(3<<29), "1.5 GB")
	eq(t, SizeText(2<<30), "2 GB")
}

func TestPinnedMatchesVersionsJSON(t *testing.T) {
	b, err := os.ReadFile("../../../versions.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Images map[string]struct{ Tag, Image string }
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	var got, want []string
	for _, i := range images {
		got = append(got, i.Tag, i.Image)
	}
	for _, k := range []string{"linux", "macos", "macosXcode"} {
		want = append(want, v.Images[k].Tag, v.Images[k].Image)
	}
	eq(t, got, want)
}

func fakeData(t *testing.T) (*fakeTart, DataDeps) {
	f := newTart(t, append(slices.Clone(mine(t)), theirs...))
	return f, f.deps(nil)
}

func TestRunRemovalWaitsDeletesWritesThenDone(t *testing.T) {
	f, data := fakeData(t)
	paths := agent.PathsFor(t.TempDir(), "", "taskbox")
	os.MkdirAll(paths.Dir, 0o755)
	ending := 2
	var evs []engine.Event
	l := New(Deps{Paths: paths, Unregister: func() error { return nil }, Log: func(string, string, js.Obj) {}, Notify: func(string) {},
		Data: &data, Ending: func() int { return ending }, Wait: func(int64) { ending-- }})
	if err := l.Handle(engine.Effect{Do: "run-removal", Everything: true}, func(e engine.Event) { evs = append(evs, e) }); err != nil {
		t.Fatal(err)
	}
	eq(t, evs[0], engine.Event{Type: "removal-step", Text: "waiting for 2 jobs or services to end"})
	eq(t, evs[len(evs)-1], engine.Event{Type: "removal-done"})
	raw, err := os.ReadFile(RemovedDataFile(paths))
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Everything bool
		Deleted    []Entry
		NotOurs    []Entry
	}
	json.Unmarshal(raw, &saved)
	if !saved.Everything || len(saved.Deleted) != len(mine(t)) || len(saved.NotOurs) != len(theirs) {
		t.Errorf("saved %s", raw)
	}
	if st, _ := os.Stat(RemovedDataFile(paths)); st.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", st.Mode())
	}
	plan, ok := l.Plan()
	var p Plan
	json.Unmarshal(plan, &p)
	if !ok || len(p.Ours) != 0 {
		t.Errorf("plan %s", plan)
	}
	_ = f
}

type memKey struct {
	pem    string
	refuse string
}

func (k *memKey) Forget() error {
	if k.refuse != "" {
		return errors.New(k.refuse)
	}
	k.pem = ""
	return nil
}

func TestRemoveDeletesTheAppsKeyBeforeDone(t *testing.T) {
	paths := agent.PathsFor(t.TempDir(), "", "taskbox")
	os.MkdirAll(paths.Dir, 0o755)
	key := &memKey{pem: "PEM"}
	var evs []engine.Event
	l := New(Deps{Paths: paths, Log: func(string, string, js.Obj) {}, GithubKey: key})
	l.Handle(engine.Effect{Do: "run-removal"}, func(e engine.Event) { evs = append(evs, e) })
	eq(t, key.pem, "")
	eq(t, evs[len(evs)-1], engine.Event{Type: "removal-done"})
}

func TestAKeyTheKeychainWontDeleteIsLoggedAndRemoveGoesOn(t *testing.T) {
	paths := agent.PathsFor(t.TempDir(), "", "taskbox")
	os.MkdirAll(paths.Dir, 0o755)
	key := &memKey{pem: "PEM", refuse: "the login keychain refused (OSStatus -25308)"}
	var logs [][2]string
	var evs []engine.Event
	l := New(Deps{Paths: paths, Log: func(m, lv string, _ js.Obj) { logs = append(logs, [2]string{m, lv}) }, GithubKey: key})
	l.Handle(engine.Effect{Do: "run-removal"}, func(e engine.Event) { evs = append(evs, e) })
	eq(t, logs, [][2]string{{copy.Say("lifecycle.github-key-left", "why", key.refuse), "error"}})
	eq(t, evs[len(evs)-1], engine.Event{Type: "removal-done"})
}

func TestOtherEffects(t *testing.T) {
	paths := agent.PathsFor(t.TempDir(), "", "taskbox")
	os.MkdirAll(paths.Items, 0o755)
	os.WriteFile(filepath.Join(paths.Items, "x"), nil, 0o600)
	os.WriteFile(paths.Binding, []byte("{}"), 0o600)
	var said, logs []string
	unregistered := 0
	l := New(Deps{Paths: paths, Unregister: func() error { unregistered++; return nil }, Notify: func(s string) { said = append(said, s) },
		Log: func(m, lv string, _ js.Obj) { logs = append(logs, lv+": "+m) }})
	rep := func(engine.Event) { t.Error("reported") }
	l.Handle(engine.Effect{Do: "open-setup"}, rep)
	eq(t, said, []string{copy.Say("lifecycle.set-up")})
	l.Handle(engine.Effect{Do: "unregister-agent"}, rep)
	eq(t, unregistered, 1)
	l.Handle(engine.Effect{Do: "delete-own-files"}, rep)
	l.Handle(engine.Effect{Do: "delete-own-files"}, rep) // and again, with nothing there
	for _, p := range []string{paths.Items, paths.Binding} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s still there", p)
		}
	}
	l.Handle(engine.Effect{Do: "nope"}, rep)
	eq(t, logs, []string{"bug: " + copy.Say("lifecycle.no-handler", "effect", "nope")})
	// Without Tart the plan still says why nothing is listed.
	plan, ok := l.Plan()
	if !ok || !strings.Contains(string(plan), `"unread"`) {
		t.Errorf("plan %s", plan)
	}
}
