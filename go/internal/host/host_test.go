package host

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/run"
)

// What this Mac reads of itself, with Apple's tools faked: no real dscl, open, osascript, fdesetup, sntp or pmset runs.

var offers = engine.Offers{Vm: true, Host: true}

func ok(stdout string) run.Result {
	zero := 0
	return run.Result{Code: &zero, Stdout: stdout}
}

func no() run.Result {
	one := 1
	return run.Result{Code: &one, Stderr: "no fake"}
}

type clock struct{ now int64 }

func (c *clock) Now() int64 { return c.now }

func newHost(t *testing.T, r run.Runner, c *clock, o engine.Offers, paired []nets.PairedAt, networks ...nets.Network) *Real {
	t.Helper()
	return NewReal(RealDeps{Run: r, Home: t.TempDir(), Offers: func() engine.Offers { return o }, Paired: func() []nets.PairedAt { return paired }, Now: c.Now, Softnet: func() bool { return true }, Networks: networks})
}

func failing(t *testing.T, h *Real) []string {
	t.Helper()
	f, err := h.Facts()
	if err != nil {
		t.Fatal(err)
	}
	return *f.Facts.Failing
}

func TestMemoryPressureHeldTenMinutes(t *testing.T) {
	c := &clock{}
	pressure := "2"
	r := func(argv []string, _ run.Options) (run.Result, error) {
		switch {
		case argv[0] == Sysctl && argv[2] == "kern.memorystatus_vm_pressure_level":
			return ok(pressure), nil
		case argv[0] == Sysctl && argv[2] == "hw.memsize":
			return ok("68719476736"), nil
		case argv[0] == SwVers:
			return ok("26.1"), nil
		}
		return no(), nil
	}
	h := newHost(t, r, c, offers, nil)
	if slices.Contains(failing(t, h), "memory") {
		t.Fatal("memory at once")
	}
	c.now += PressureMs - 1
	if slices.Contains(failing(t, h), "memory") {
		t.Fatal("memory too early")
	}
	c.now++
	if !slices.Contains(failing(t, h), "memory") {
		t.Fatal("no memory check")
	}
	pressure = "1"
	if slices.Contains(failing(t, h), "memory") {
		t.Fatal("memory not cleared")
	}
}

func TestSoftnet(t *testing.T) {
	c := &clock{}
	soft := true
	h := NewReal(RealDeps{Run: func([]string, run.Options) (run.Result, error) { return ok("26.1"), nil }, Home: t.TempDir(), Offers: func() engine.Offers { return offers }, Now: c.Now, Softnet: func() bool { return soft }})
	if slices.Contains(failing(t, h), "softnet") {
		t.Fatal("softnet failing")
	}
	soft = false
	if !slices.Contains(failing(t, h), "softnet") {
		t.Fatal("softnet not failing")
	}
	// a file that isn't setuid root isn't Softnet
	f := filepath.Join(t.TempDir(), "softnet")
	os.WriteFile(f, nil, 0o755)
	if SoftnetReady(f) || SoftnetReady(filepath.Join(t.TempDir(), "none")) {
		t.Fatal("not Softnet")
	}
}

// tsRun answers Tailscale's status CLI: running, or failing.
func tsRun(up *bool, reads *int) run.Runner {
	return func(argv []string, _ run.Options) (run.Result, error) {
		if !strings.HasSuffix(argv[0], "/Tailscale") {
			return no(), nil
		}
		*reads++
		if *up {
			return ok(`{"BackendState":"Running","Self":{"TailscaleIPs":["100.64.0.1"]},"Peer":{}}`), nil
		}
		return no(), nil
	}
}

func tailscale(r run.Runner, c *clock) nets.Network {
	return nets.TailscaleNetwork(nets.TailscaleDeps{TailnetDeps: nets.TailnetDeps{Run: r, Exists: func(string) bool { return true }}, Now: c.Now})
}

func TestPairedMacNeedsTailscale(t *testing.T) {
	c := &clock{}
	up, reads := false, 0
	r := tsRun(&up, &reads)
	n := tailscale(r, c)
	h := newHost(t, r, c, offers, nil, n)
	f, _ := h.Facts()
	if f.Facts.Network.SelfOnline || len(n.Listen()) != 0 || slices.Contains(*f.Facts.Failing, "tailscale") {
		t.Fatalf("facts %+v", f)
	}
	h = newHost(t, r, c, offers, []nets.PairedAt{{Address: "100.64.0.2"}}, n)
	if !slices.Contains(failing(t, h), "tailscale") {
		t.Fatal("a paired Mac needs Tailscale")
	}
}

func TestTailscaleReadEveryFifteenSeconds(t *testing.T) {
	c := &clock{}
	up, reads := true, 0
	r := tsRun(&up, &reads)
	n := tailscale(r, c)
	h := newHost(t, r, c, offers, []nets.PairedAt{{Address: "100.64.0.2"}}, n)
	for i := 0; i < 3; i++ {
		f, _ := h.Facts()
		if !f.Facts.Network.SelfOnline {
			t.Fatal("not online")
		}
		c.now += 5_000
	}
	if reads != 1 || n.Reads() != 1 || !slices.Equal(n.Listen(), []string{"100.64.0.1"}) {
		t.Fatalf("reads %d %d %v", reads, n.Reads(), n.Listen())
	}
	up = false
	if slices.Contains(failing(t, h), "tailscale") {
		t.Fatal("down at once")
	}
	for i := 0; i < nets.TailscaleDownReads; i++ {
		c.now += 5_000
		failing(t, h)
	}
	if !slices.Contains(failing(t, h), "tailscale") {
		t.Fatal("never down")
	}
}

func TestClockCheck(t *testing.T) {
	c := &clock{}
	offset, answers := "+0.012345", 0
	r := func(argv []string, _ run.Options) (run.Result, error) {
		if argv[0] == Sntp {
			answers++
			if offset == "" {
				return no(), nil
			}
			return ok(offset + " +/- 0.011702 time.apple.com 17.253.28.45\n"), nil
		}
		return no(), nil
	}
	h := newHost(t, r, c, engine.Offers{}, nil)
	has := func() bool { return slices.Contains(failing(t, h), "clock") }
	if has() {
		t.Fatal("clock off")
	}
	offset = "-301.5"
	if has() || answers != 1 {
		t.Fatalf("read again too soon: %d", answers)
	}
	c.now += ClockEveryMs
	if !has() {
		t.Fatal("clock not off")
	}
	offset = ""
	c.now += ClockEveryMs
	if !has() {
		t.Fatal("no answer should keep the last reading")
	}
	offset = "+299.0"
	c.now += ClockEveryMs
	if has() {
		t.Fatal("clock still off")
	}
	if _, ok := SntpOffsetMs("garbage"); ok {
		t.Fatal("garbage")
	}
	if ms, _ := SntpOffsetMs("+0.012345 +/- 0.0117 time.apple.com 1.2.3.4"); ms < 12.3 || ms > 12.4 {
		t.Fatal(ms)
	}
}

func TestTimeServer(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "ntp.conf"), []byte("server time.euro.apple.com\n"), 0o644)
	if TimeServer(filepath.Join(dir, "ntp.conf")) != "time.euro.apple.com" || TimeServer(filepath.Join(dir, "none")) != "time.apple.com" {
		t.Fatal("time server")
	}
}

func TestFileVaultReadHourly(t *testing.T) {
	c := &clock{}
	out, reads := "FileVault is On.\n", 0
	r := func(argv []string, _ run.Options) (run.Result, error) {
		if argv[0] == Fdesetup {
			reads++
			if out == "" {
				return no(), nil
			}
			return ok(out), nil
		}
		return no(), nil
	}
	h := newHost(t, r, c, engine.Offers{}, nil)
	fv := func() *bool {
		f, _ := h.Facts()
		return f.Facts.FileVault
	}
	if v := fv(); v == nil || !*v {
		t.Fatal("not on")
	}
	out = "FileVault is Off.\n"
	if v := fv(); v == nil || !*v || reads != 1 {
		t.Fatal("read again too soon")
	}
	c.now += FileVaultEveryMs
	if v := fv(); v == nil || *v {
		t.Fatal("not off")
	}
	out = ""
	c.now += FileVaultEveryMs
	if v := fv(); v == nil || *v {
		t.Fatal("unreadable should keep the last")
	}
	if _, known := FileVaultOf("garbage"); known {
		t.Fatal("garbage")
	}
}

func TestSlowReadingsAreNotEveryTurn(t *testing.T) {
	counts := map[string]int{}
	r := func(argv []string, _ run.Options) (run.Result, error) {
		counts[argv[0]]++
		switch {
		case len(argv) > 2 && argv[2] == "hw.memsize":
			return ok("68719476736"), nil
		case argv[0] == SwVers:
			return ok("26.1"), nil
		case argv[0] == Pmset:
			return ok(" sleep 0\n"), nil
		}
		return ok("1"), nil
	}
	c := &clock{}
	h := newHost(t, r, c, offers, nil)
	for i := 0; i < 6; i++ {
		f, _ := h.Facts()
		if *f.Facts.RamGB != 64 {
			t.Fatal(*f.Facts.RamGB)
		}
		c.now += 5000
	}
	if got := []int{counts[SwVers], counts[Pmset], counts[Sysctl]}; !slices.Equal(got, []int{1, 1, 2}) {
		t.Fatalf("%v", got)
	}
	c.now += 60_000
	h.Facts()
	if got := []int{counts[SwVers], counts[Pmset], counts[Sysctl]}; !slices.Equal(got, []int{1, 2, 3}) {
		t.Fatalf("%v", got)
	}
}

// space is a Mac as Apple's tools answer: free space as macOS counts it, in bytes.
func space(t *testing.T, free *string, o engine.Offers) (*Real, *clock) {
	c := &clock{}
	r := func(argv []string, _ run.Options) (run.Result, error) {
		switch argv[0] {
		case Osascript:
			return ok(*free), nil
		case SwVers:
			return ok("26.1"), nil
		case Fdesetup:
			return ok("FileVault is On."), nil
		}
		return no(), nil
	}
	return newHost(t, r, c, o, nil), c
}

func TestFreeSpace(t *testing.T) {
	free := "96864524657"
	h, c := space(t, &free, engine.Offers{Vm: true, Host: true, Github: true})
	f, _ := h.Facts()
	if *f.Facts.Disk != (engine.Disk{Free: 96, Need: DiskVMGB}) || slices.Contains(*f.Facts.Failing, "disk") {
		t.Fatalf("%+v", f.Facts.Disk)
	}
	free = "22000000000"
	c.now += 60_000
	f, _ = h.Facts()
	if !slices.Equal(*f.Facts.Failing, []string{"disk"}) || f.Facts.Disk.Free != 22 {
		t.Fatalf("%v %+v", *f.Facts.Failing, f.Facts.Disk)
	}
	free = "9000000000"
	c.now += 60_000
	if got := failing(t, h); !slices.Equal(got, []string{"disk-hard"}) {
		t.Fatal(got)
	}
}

func TestHostJobsAloneNeverAsksForAVMsRoom(t *testing.T) {
	free := "22000000000"
	h, _ := space(t, &free, engine.Offers{Host: true})
	f, _ := h.Facts()
	if len(*f.Facts.Failing) != 0 || f.Facts.Disk != nil {
		t.Fatalf("%v %+v", *f.Facts.Failing, f.Facts.Disk)
	}
}

func TestFreeSpaceFallsBackToStatfs(t *testing.T) {
	free := ""
	h, _ := space(t, &free, engine.Offers{Host: true})
	if _, err := h.Facts(); err != nil {
		t.Fatal(err)
	}
}

func TestChecksHoldNothingAboutSpaceOrVMs(t *testing.T) {
	free := "5000000000"
	h, _ := space(t, &free, engine.Offers{Vm: true, Host: true, Github: true})
	failed, shown := h.Checks(engine.Offers{})
	if len(failed) != 0 || !slices.Equal(shown, []string{copy.Say("check.macos-ok"), copy.Say("check.filevault")}) {
		t.Fatalf("%v %v", failed, shown)
	}
}

func TestAccountsOf(t *testing.T) {
	ids := strings.Join([]string{"_mbsetupuser   248", "daemon         1", "nobody         -2", "root           0", "builder        501", "studio         502", "odd;name       503", "noguid         504"}, "\n")
	guids := strings.Join([]string{"_mbsetupuser 1111", "builder 11111111-2222-3333-4444-aaaaaaaaaaaa", "studio 66666666-7777-8888-9999-AAAAAAAAAAAA", "odd;name 66666666-7777-8888-9999-AAAAAAAAAAAB"}, "\n")
	want := []engine.Account{{UID: 501, GUID: "11111111-2222-3333-4444-AAAAAAAAAAAA", Name: "builder"}, {UID: 502, GUID: "66666666-7777-8888-9999-AAAAAAAAAAAA", Name: "studio"}}
	if got := AccountsOf(ids, guids); !reflect.DeepEqual(got, want) {
		t.Fatalf("%v", got)
	}
}

func TestAccountsSilentDscl(t *testing.T) {
	h := newHost(t, func([]string, run.Options) (run.Result, error) { return no(), nil }, &clock{}, offers, nil)
	if got, why := h.Accounts(); got != nil || why != copy.Say("host.dscl-silent") {
		t.Fatal(why)
	}
	if _, why := h.Account(); !strings.Contains(why, "account record") {
		t.Fatal(why)
	}
	if !h.AccountGone(engine.Account{GUID: "x"}) {
		t.Fatal("silent dscl is gone")
	}
}

func TestAccountRead(t *testing.T) {
	var argv0 []string
	r := func(argv []string, _ run.Options) (run.Result, error) {
		argv0 = argv
		return ok("GeneratedUID: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\nUniqueID: " + strconv.Itoa(os.Getuid()) + "\n"), nil
	}
	h := newHost(t, r, &clock{}, offers, nil)
	a, why := h.Account()
	if why != "" || a.GUID != "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE" || a.UID != int64(os.Getuid()) || argv0[0] != Dscl {
		t.Fatalf("%+v %q", a, why)
	}
}

func itoa(n int) string {
	return strings.TrimSpace(strings.Repeat(" ", 0) + string(rune('0'+0)) + "")[:0] + fmtInt(n)
}

func fmtInt(n int) string {
	if n == 0 {
		return "0"
	}
	s := ""
	for ; n > 0; n /= 10 {
		s = string(rune('0'+n%10)) + s
	}
	return s
}

// fakeNet is a network that answers Nearby with a fixed read.
type fakeNet struct {
	nets.Network
	provider string
	read     nets.NetworkRead
}

func (f fakeNet) Provider() string         { return f.provider }
func (f fakeNet) Nearby() nets.NetworkRead { return f.read }

func found(n int) nets.NetworkRead {
	m := make([]nets.Node, n)
	return nets.NetworkRead{OK: true, State: nets.NetworkState{Running: true, State: "Running", Machines: m, Local: true}}
}

func TestNearby(t *testing.T) {
	tsUp := nets.NetworkRead{OK: true, State: nets.NetworkState{Running: true, State: "Running"}}
	tsOff := nets.NetworkRead{OK: true, State: nets.NetworkState{State: "Stopped"}}
	tsOut := nets.NetworkRead{Why: nets.WhyUnreadable, Detail: "logged out"}
	absent := nets.NetworkRead{Why: nets.WhyAbsent}
	nearby := func(without bool, ts, direct nets.NetworkRead) nets.NetworkRead {
		h := newHost(t, nil, &clock{}, offers, nil, fakeNet{provider: "tailscale", read: ts}, fakeNet{provider: "direct", read: direct})
		return h.Nearby(without)
	}
	for i, c := range []struct {
		without    bool
		ts, direct nets.NetworkRead
		want       nets.NetworkRead
	}{
		{false, tsUp, found(1), tsUp},
		{true, tsUp, found(1), tsUp},
		{false, tsOff, found(1), tsOff},
		{false, tsOut, found(1), tsOut},
		{true, tsOff, found(1), found(1)},
		{false, absent, found(0), found(0)},
	} {
		if got := nearby(c.without, c.ts, c.direct); !reflect.DeepEqual(got, c.want) {
			t.Fatalf("case %d: %+v", i, got)
		}
	}
}

func TestToolsUnwiredAndWired(t *testing.T) {
	h := newHost(t, nil, &clock{}, offers, nil)
	if n := h.Tools(offers); n.State != "failed" || n.Detail != copy.Say("host.tart-unwired") {
		t.Fatalf("%+v", n)
	}
	if n := h.Github(nil); n.State != "failed" || n.Detail != copy.Say("host.github-unwired") {
		t.Fatalf("%+v", n)
	}
	tools := &fakeTools{tart: TartResult{OK: true, Path: "/x/tart", Fetched: true}}
	h = NewReal(RealDeps{Run: nil, Home: t.TempDir(), Softnet: func() bool { return true }, Tools: tools, Networks: []nets.Network{fakeNet{}}})
	if n := h.Tools(offers); n.State != "done" || n.Detail != copy.Say("host.tart-downloaded", "path", "/x/tart") {
		t.Fatalf("%+v", n)
	}
	tools.tart = TartResult{OK: true, Path: "/x/tart"}
	if n := h.Tools(offers); n.Detail != copy.Say("host.tart-ready", "path", "/x/tart") {
		t.Fatalf("%+v", n)
	}
	h = NewReal(RealDeps{Home: t.TempDir(), Softnet: func() bool { return false }, Tools: tools, Networks: []nets.Network{fakeNet{}}})
	if n := h.Tools(offers); n.Detail != copy.Say("host.no-softnet") {
		t.Fatalf("%+v", n)
	}
	tools.tart = TartResult{Why: "no download"}
	if n := h.Tools(offers); n.Detail != "no download" {
		t.Fatalf("%+v", n)
	}
	if n := h.Github(func(string) {}); n.Detail != "gh" {
		t.Fatalf("%+v", n)
	}
}

type fakeTools struct{ tart TartResult }

func (f *fakeTools) Tart() TartResult { return f.tart }
func (f *fakeTools) Github(func(string)) Need {
	return Need{State: "done", Detail: "gh"}
}

func TestFallbacksForWhatTheTypeScriptLacks(t *testing.T) {
	h := newHost(t, nil, &clock{}, offers, nil)
	called := false
	if h.DirectAddress() != "" || h.Lan() != "" {
		t.Fatal("none")
	}
	h.Discover("x")
	h.Undiscover("x")
	h.RecheckPerson()
	if said, ok := h.NewTLSKey(); ok || said != copy.Say("tls.key-fine") {
		t.Fatal(said)
	}
	if err := h.DialDirect("a", func() error { called = true; return nil }, nil); err != nil || !called {
		t.Fatal("dial")
	}
}

func TestOpenUsersAndName(t *testing.T) {
	var got [][]string
	r := func(argv []string, o run.Options) (run.Result, error) {
		got = append(got, argv)
		if argv[0] == Scutil {
			return ok("studio\n"), nil
		}
		return ok(""), nil
	}
	h := newHost(t, r, &clock{}, offers, nil)
	h.OpenUsers()
	if h.Name() != "studio" || !reflect.DeepEqual(got[0], []string{Open, UsersSettings}) {
		t.Fatalf("%v", got)
	}
	h = newHost(t, func([]string, run.Options) (run.Result, error) { return no(), nil }, &clock{}, offers, nil)
	if h.Name() != "this-mac" {
		t.Fatal("name")
	}
}

func TestConcurrentFacts(t *testing.T) {
	r := func(argv []string, _ run.Options) (run.Result, error) { return ok("26.1"), nil }
	h := newHost(t, r, &clock{}, offers, nil)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); h.Facts(); h.MacOS() }()
	}
	wg.Wait()
}
