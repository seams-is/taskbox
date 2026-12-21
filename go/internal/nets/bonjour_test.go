package nets_test

import (
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// Bonjour on the direct path (bonjour.go), with a fake helper: no Bonjour, no Local Network, nothing on this Mac's
// network. What the helper says becomes Add a Mac's rows; it runs only while wanted; it holds a bounded number; it
// never lists this Mac, a look-alike name, a VM bridge's address or one off this Mac's networks. The tests of
// Add a Mac's list (macs.ts: macsOf, listMacs, keptHello, and realHost's nearby) are in the shell's.

const appPath = "/Applications/Taskbox.app"

// fakeRun is a helper as the fake spawner starts it: its argv, a way to say a line, and its end.
type fakeRun struct {
	argv   []string
	say    func(string)
	exited chan *int
	killed bool
}

func (r *fakeRun) Kill() {
	r.killed = true
	r.exited <- nil
}
func (r *fakeRun) Wait() *int   { return <-r.exited }
func (r *fakeRun) end(code int) { r.exited <- &code }

type rig struct {
	b    *nets.Bonjour
	mu   sync.Mutex
	runs []*fakeRun
	logs []string
	t    int64
}

func newRig(app string, spawn func(*rig, []string, func(string)) nets.Helper) *rig {
	x := &rig{}
	if spawn == nil {
		spawn = func(x *rig, argv []string, onLine func(string)) nets.Helper {
			r := &fakeRun{argv: argv, say: onLine, exited: make(chan *int, 1)}
			x.runs = append(x.runs, r)
			return r
		}
	}
	x.b = nets.NewBonjour(nets.BonjourDeps{
		App:   app,
		Spawn: func(argv []string, onLine func(string)) nets.Helper { return spawn(x, argv, onLine) },
		Now:   func() int64 { x.mu.Lock(); defer x.mu.Unlock(); return x.t },
		Log:   func(l string) { x.mu.Lock(); x.logs = append(x.logs, l); x.mu.Unlock() },
	})
	return x
}

func (x *rig) tick(ms int64) { x.mu.Lock(); x.t += ms; x.mu.Unlock() }
func (x *rig) logged() []string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return slices.Clone(x.logs)
}

// settle waits for the goroutine that watches the helper's end.
func settle(t *testing.T, ok func() bool) {
	t.Helper()
	for i := 0; i < 1000; i++ {
		if ok() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("never settled")
}

var advert = nets.Advert{Name: "mac-a", Port: peer.PeerPort, Interfaces: []string{"en0", "en1"}}

func all(string) bool { return true }

func said(r *fakeRun, v string) { r.say(v) }

func found(name string, port int, addrs ...string) string {
	list := make([]string, len(addrs))
	for i, a := range addrs {
		list[i] = strconv.Quote(a)
	}
	s := `{"found":` + strconv.Quote(name) + `,"addresses":[` + strings.Join(list, ",") + `]`
	if port != 0 {
		s += `,"port":` + strconv.Itoa(port)
	}
	return s + "}"
}

func names(ns []nets.Node) []string {
	out := []string{}
	for _, n := range ns {
		out = append(out, n.Name)
	}
	return out
}

func TestTheHelpersLines(t *testing.T) {
	ev := func(l string) (nets.BonjourEvent, bool) { return nets.EventOf(l) }
	if e, _ := ev(found("mac-b", 47821, "192.168.1.30", "fe80::1", "100.64.0.2", "127.0.0.1", "mac-c")); !reflect.DeepEqual(e, nets.BonjourEvent{Kind: "found", Name: "mac-b", Addresses: []string{"192.168.1.30"}, Port: 47821}) {
		t.Errorf("%+v", e)
	}
	if e, _ := ev(found("mac-b", 99999, "192.168.1.30")); e.Port != peer.PeerPort {
		t.Errorf("%+v", e)
	}
	if e, _ := ev(`{"found":"mac-b","addresses":["192.168.1.30"],"port":"47821"}`); e.Port != peer.PeerPort {
		t.Errorf("%+v", e)
	}
	if e, _ := ev(`{"found":"mac-b","addresses":["192.168.1.30"],"port":47821.5}`); e.Port != peer.PeerPort {
		t.Errorf("%+v", e)
	}
	if e, ok := ev(`{"lost":"mac-b"}`); !ok || e.Kind != "lost" || e.Name != "mac-b" {
		t.Errorf("%+v", e)
	}
	if e, ok := ev(`{"denied":true}`); !ok || e.Kind != "denied" {
		t.Errorf("%+v", e)
	}
	if e, ok := ev(`{"failed":"dns_sd -65537"}`); !ok || e.Kind != "failed" || e.Failed != "dns_sd -65537" {
		t.Errorf("%+v", e)
	}
	if e, _ := ev(`{"failed":"a\u0007b​c   d"}`); e.Failed != "a b c d" {
		t.Errorf("%q", e.Failed)
	}
	many := make([]string, 12)
	for i := range many {
		many[i] = "192.168.1." + strconv.Itoa(30+i)
	}
	if e, _ := ev(found("mac-b", 0, many...)); len(e.Addresses) != 8 {
		t.Errorf("%d", len(e.Addresses))
	}
	for _, l := range []string{"", "not json", "[]", "{}", `{"found":""}`, `{"found":"a"}`, `{"lost":1}`, "null"} {
		if e, ok := ev(l); ok {
			t.Errorf("%q: %+v", l, e)
		}
	}
}

func TestOnlyALocalHostNameShapedNameIsTaken(t *testing.T) {
	for _, n := range []string{"mac-b", "Mac-Studio", "a", strings.Repeat("x", 63)} {
		if !nets.IsInstanceName(n) {
			t.Error(n)
		}
	}
	// A zero-width space, a non-breaking hyphen, a Cyrillic a.
	for _, n := range []string{"Mac-Studio​", "Mac‑Studio", "Mаc-Studio", "mac b", "-mac", "mac-", strings.Repeat("x", 64), "mac.b", "", "Mac-Studio\u0007", "mac-b\n"} {
		if nets.IsInstanceName(n) {
			t.Errorf("%q", n)
		}
	}
	if _, ok := nets.EventOf(found("Mac-Studio​", 0, "192.168.1.66")); ok {
		t.Error("found")
	}
	if _, ok := nets.EventOf(`{"lost":"Mac-Studio​"}`); ok {
		t.Error("lost")
	}
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	r := x.runs[0]
	said(r, found("Mac-Studio", 0, "192.168.1.30"))
	said(r, found("Mac-Studio​", 0, "192.168.1.66"))
	said(r, `{"lost":"Mac-Studio\ufeff"}`)
	var addrs []string
	for _, m := range x.b.Machines("mac-a", all) {
		addrs = append(addrs, m.Address)
	}
	if !slices.Equal(addrs, []string{"192.168.1.30"}) {
		t.Errorf("%v", addrs)
	}
}

func TestTheServiceTypeIsAValidOneAndInTheAppsInfoPlist(t *testing.T) {
	if !strings.HasSuffix(nets.BonjourService, "._tcp") || len(strings.TrimSuffix(nets.BonjourService[1:], "._tcp")) > 15 {
		t.Error(nets.BonjourService)
	}
	plist, err := os.ReadFile("../../../app/Info.plist")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(plist), "<key>NSBonjourServices</key><array><string>"+nets.BonjourService+"</string></array>") {
		t.Error("NSBonjourServices")
	}
}

func TestStartsTheAppsBinaryAChangeStartsItAfreshNilStopsIt(t *testing.T) {
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	x.b.Want(&advert)
	if len(x.runs) != 1 || !slices.Equal(x.runs[0].argv, []string{appPath + "/Contents/MacOS/Taskbox", nets.BonjourArg, "mac-a", "47821", "en0", "en1"}) || !x.b.On() {
		t.Fatalf("%d %v", len(x.runs), x.runs[0].argv)
	}
	x.b.Want(&nets.Advert{Name: "mac-a", Port: peer.PeerPort, Interfaces: []string{"en0"}})
	if len(x.runs) != 2 || !x.runs[0].killed || x.runs[1].killed {
		t.Fatal("restart")
	}
	x.b.Want(nil)
	if !x.runs[1].killed || x.b.On() {
		t.Error("stop")
	}
}

func TestNeverStartedWithNoAppNoInterfaceOrASpawnThatFails(t *testing.T) {
	none := newRig("", nil)
	none.b.Want(&advert)
	none.b.Want(&nets.Advert{Name: "mac-a", Port: peer.PeerPort})
	if len(none.runs) != 0 || none.b.On() || len(none.b.Machines("mac-a", all)) != 0 {
		t.Error("no app")
	}
	nointerface := newRig(appPath, nil)
	nointerface.b.Want(&nets.Advert{Name: "mac-a", Port: peer.PeerPort})
	if len(nointerface.runs) != 0 {
		t.Error("no interface")
	}
	fails := newRig(appPath, func(*rig, []string, func(string)) nets.Helper { return nil })
	fails.b.Want(&advert)
	if fails.b.On() {
		t.Error("fails")
	}
}

func TestAHelperThatEndsByItselfIsntStartedAgainForAWhile(t *testing.T) {
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	x.runs[0].say(found("mac-b", peer.PeerPort, "192.168.1.30"))
	x.runs[0].end(1)
	settle(t, func() bool { return !x.b.On() && len(x.logged()) == 1 })
	if len(x.b.Machines("mac-a", all)) != 0 {
		t.Error("found goes")
	}
	if got := x.logged(); !slices.Equal(got, []string{"Add a Mac's search for Macs on this network stopped (exit 1); it starts again within a minute while Add a Mac is open. Meanwhile, type the other Mac's address."}) {
		t.Errorf("%v", got)
	}
	x.b.Want(&advert)
	if len(x.runs) != 1 {
		t.Fatal("started again at once")
	}
	x.tick(nets.BonjourRetryMs)
	x.b.Want(&advert)
	if len(x.runs) != 2 {
		t.Fatal("not started again")
	}
	x.runs[1].end(0)
	settle(t, func() bool { return !x.b.On() })
	if len(x.logged()) != 1 {
		t.Error("an exit of 0 isn't logged")
	}
}

func TestListsWhatItFoundNotThisMacAndOnlyAtAnAddressKept(t *testing.T) {
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	r := x.runs[0]
	said(r, found("mac-b", peer.PeerPort, "192.168.64.9", "192.168.1.30"))
	said(r, found("Mac-A", peer.PeerPort, "192.168.1.20"))
	said(r, found("mac-c", 47999, "10.0.0.9"))
	said(r, found("far", peer.PeerPort, "172.16.0.9"))
	keep := func(ip string) bool { return strings.HasPrefix(ip, "192.168.1.") || strings.HasPrefix(ip, "10.0.0.") }
	// Newest first: the order their hellos go in.
	want := []nets.Node{
		{ID: "bonjour:mac-c", Online: true, Address: "10.0.0.9:47999", Name: "mac-c", OS: "taskbox"},
		{ID: "bonjour:mac-b", Online: true, Address: "192.168.1.30", Name: "mac-b", OS: "taskbox"},
	}
	if got := x.b.Machines("mac-a", keep); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	said(r, `{"lost":"mac-c"}`)
	said(r, found("mac-b", 0))
	if got := x.b.Machines("mac-a", keep); len(got) != 0 {
		t.Errorf("%+v", got)
	}
}

func TestAFloodHoldsAtMostBonjourHeldTheOldestGoingForTheNewest(t *testing.T) {
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	r := x.runs[0]
	for i := 0; i < 200; i++ {
		said(r, found("fake-"+strconv.Itoa(i), 0, "192.168.1."+strconv.Itoa(i%200+30)))
	}
	if n := len(x.b.Machines("mac-a", all)); n != nets.BonjourHeld {
		t.Fatalf("%d", n)
	}
	said(r, found("fake-199", 0, "192.168.1.250"))
	var at string
	for _, m := range x.b.Machines("mac-a", all) {
		if m.Name == "fake-199" {
			at = m.Address
		}
	}
	if at != "192.168.1.250" {
		t.Errorf("%s", at)
	}
	said(r, found("mac-b", 0, "192.168.1.9"))
	held := x.b.Machines("mac-a", all)
	if len(held) != nets.BonjourHeld || held[0].Name != "mac-b" || slices.Contains(names(held), "fake-72") {
		t.Errorf("%d %s", len(held), held[0].Name)
	}
}

func TestAnAdvertMacOSRenamedOnAConflictIsHeldByTheNameItIsFor(t *testing.T) {
	for n, want := range map[string]bool{"mac-b (2)": true, "mac-b (999)": true, "mac-b (1)": false, "mac-b (02)": false, "mac-b(2)": false, "mac-b (2) (3)": false} {
		if nets.IsInstanceName(n) != want {
			t.Error(n)
		}
	}
	if nets.AdvertBase("mac-b (2)") != "mac-b" {
		t.Error("base")
	}
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	said(x.runs[0], found("mac-b (2)", 0, "192.168.1.30"))
	said(x.runs[0], found("mac-a (2)", 0, "192.168.1.31"))
	if got := names(x.b.Machines("mac-a", all)); !slices.Equal(got, []string{"mac-b (2)"}) {
		t.Errorf("%v", got)
	}
}

func TestLocalNetworkDeniedIsLoggedOnceFailuresOnceARun(t *testing.T) {
	x := newRig(appPath, nil)
	x.b.Want(&advert)
	for i := 0; i < 3; i++ {
		said(x.runs[0], `{"denied":true}`)
	}
	for i := 0; i < 100; i++ {
		said(x.runs[0], `{"failed":"dns_sd -`+strconv.Itoa(65537+i)+`"}`)
	}
	want := []string{
		"Add a Mac can't list Macs on this network: macOS's Local Network permission is off for taskbox. Turn it on in System Settings > Privacy & Security > Local Network, or type the other Mac's address.",
		"Add a Mac can't list Macs on this network just now (dns_sd -65537): type the other Mac's address.",
	}
	if !x.b.Denied() || !slices.Equal(x.logged(), want) {
		t.Errorf("%v", x.logged())
	}
	said(x.runs[0], found("mac-b", 0, "192.168.1.30"))
	if x.b.Denied() {
		t.Error("a Mac found means it isn't denied")
	}
}

func TestBonjourRunsWhileAnyOpenerHasAddAMacOpen(t *testing.T) {
	var o nets.Openers
	o.Open("app", 300_000)
	o.Open("cli-123", 300_000)
	o.Close("cli-123")
	if !o.Any(1_000) {
		t.Error("app's is on")
	}
	o.Close("app")
	if o.Any(1_000) {
		t.Error("none")
	}
	o.Open("cli-9", 300_000)
	if !o.Any(299_999) || o.Any(300_000) {
		t.Error("lapses")
	}
}

// The real helper's pipes, with a shell script in its place: it says a line, and ends when its input closes.
func TestTheRealHelperReadsLinesAndEnds(t *testing.T) {
	lines := make(chan string, 4)
	h := nets.SpawnProcess([]string{"/bin/sh", "-c", `echo '{"denied":true}'; printf '{"lost":"a"}\n{"lost":"b"}\n'; exit 3`}, func(l string) { lines <- l })
	if h == nil {
		t.Fatal("no helper")
	}
	code := h.Wait()
	if code == nil || *code != 3 {
		t.Errorf("%v", code)
	}
	close(lines)
	var got []string
	for l := range lines {
		got = append(got, l)
	}
	if !slices.Equal(got, []string{`{"denied":true}`, `{"lost":"a"}`, `{"lost":"b"}`}) {
		t.Errorf("%v", got)
	}
	// Killed, it has no code; one that can't start is nil.
	k := nets.SpawnProcess([]string{"/bin/sh", "-c", "read x"}, func(string) {})
	k.Kill()
	if k.Wait() != nil {
		t.Error("killed")
	}
	if nets.SpawnProcess([]string{"/nonexistent/taskbox"}, func(string) {}) != nil {
		t.Error("missing")
	}
}
