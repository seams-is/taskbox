package nets_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/run"
)

// This Mac's Tailscale, read through the app's CLI: whether it is up, its own address, and its peers (tailnet.ts).
// The runner is a fake: no real Tailscale runs.

const app = "/Applications/Tailscale.app"

func okRun(stdout string) run.Result {
	zero := 0
	return run.Result{Code: &zero, Stdout: stdout}
}

type obj = map[string]any

// tailscale is a runner that answers status with the JSON of status, and the argv it was called with.
func tailscale(status any) (run.Runner, *[][]string) {
	calls := &[][]string{}
	return func(argv []string, o run.Options) (run.Result, error) {
		*calls = append(*calls, argv)
		return okRun(string(js.Marshal(status))), nil
	}, calls
}

func peerOf(over obj) obj {
	p := obj{"ID": "nAbc123", "Online": true, "TailscaleIPs": []string{"100.101.102.103", "fd7a:115c:a1e0::1"}, "HostName": "Mac B", "DNSName": "mac-b." + strings.Join([]string{"tail1234", "ts", "net"}, ".") + ".", "OS": "macOS", "LastSeen": "0001-01-01T00:00:00Z"}
	for k, v := range over {
		p[k] = v
	}
	return p
}

func exists(string) bool { return true }
func absent(string) bool { return false }

func read(r run.Runner, ex func(string) bool) nets.NetworkRead {
	return nets.ReadTailnet(nets.TailnetDeps{Run: r, App: app, Exists: ex})
}

func TestRunsTheCLIInsideTheApp(t *testing.T) {
	r, calls := tailscale(obj{"BackendState": "Running", "Peer": obj{}})
	read(r, exists)
	if want := [][]string{{app + "/Contents/MacOS/Tailscale", "status", "--json"}}; !reflect.DeepEqual(*calls, want) {
		t.Errorf("%v", *calls)
	}
}

func TestSelfAndPeers(t *testing.T) {
	r, _ := tailscale(obj{"BackendState": "Running", "Self": obj{"ID": "nSelf01", "TailscaleIPs": []string{"fd7a::2", "100.64.0.7"}}, "Peer": obj{
		"a": peerOf(nil),
		"b": peerOf(obj{"ID": "bad id!"}),
		"c": peerOf(obj{"ID": "nOther1", "Online": false, "TailscaleIPs": []string{"192.168.1.2", "100.128.0.1"}, "DNSName": "", "HostName": "old‮name", "OS": "linux", "LastSeen": "2026-12-01T10:00:00Z"}),
	}})
	got := read(r, exists)
	want := nets.NetworkRead{OK: true, State: nets.NetworkState{Running: true, State: "Running", Self: "100.64.0.7", SelfID: "nSelf01", Machines: []nets.Node{
		{ID: "nAbc123", Online: true, Address: "100.101.102.103", Name: "mac-b", OS: "macOS"},
		{ID: "nOther1", Online: false, Name: "old name", OS: "linux", LastSeen: time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).UnixMilli()},
	}}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	// It goes out as the TypeScript's object does: no lastSeen for never, address null for none.
	b, _ := json.Marshal(got)
	if s := string(b); !strings.Contains(s, `{"id":"nAbc123","online":true,"address":"100.101.102.103","name":"mac-b","os":"macOS"}`) || !strings.Contains(s, `"address":null,"name":"old name","os":"linux","lastSeen":1796119200000}`) {
		t.Errorf("%s", s)
	}
}

func TestPeersKeepTheOrderTailscaleWroteThem(t *testing.T) {
	r := func([]string, run.Options) (run.Result, error) {
		return okRun(`{"BackendState":"Running","Peer":{"nodekey:z":{"ID":"nZ"},"nodekey:a":{"ID":"nA"},"nodekey:m":{"ID":"nM"}}}`), nil
	}
	var ids []string
	for _, m := range read(r, exists).State.Machines {
		ids = append(ids, m.ID)
	}
	if !slices.Equal(ids, []string{"nZ", "nA", "nM"}) {
		t.Errorf("%v", ids)
	}
}

func TestOwnerIsTheAccountItIsSignedInAs(t *testing.T) {
	r, _ := tailscale(obj{"BackendState": "Running", "User": obj{"42": obj{"LoginName": "toby@example.com"}}, "Peer": obj{"a": peerOf(obj{"UserID": 42}), "b": peerOf(obj{"ID": "nB", "UserID": 7})}})
	m := read(r, exists).State.Machines
	if m[0].Owner != "toby@example.com" || m[1].Owner != "" {
		t.Errorf("%+v", m)
	}
}

func TestAbsentIsNotAFailureAndFailuresSaySo(t *testing.T) {
	r, _ := tailscale(obj{})
	if got := read(r, absent); !reflect.DeepEqual(got, nets.NetworkRead{Why: "absent"}) {
		t.Errorf("%+v", got)
	}
	one := 1
	failed := func([]string, run.Options) (run.Result, error) {
		return run.Result{Code: &one, Stderr: "denied\u001b[31m"}, nil
	}
	if got := read(failed, exists); !reflect.DeepEqual(got, nets.NetworkRead{Why: "unreadable", Detail: "denied [31m"}) {
		t.Errorf("%+v", got)
	}
	timed := func([]string, run.Options) (run.Result, error) { return run.Result{TimedOut: true}, nil }
	if got := read(timed, exists); !reflect.DeepEqual(got, nets.NetworkRead{Why: "timeout"}) {
		t.Errorf("%+v", got)
	}
	for _, out := range []string{"[]", "null", "7", "", "{", `{"a":1} x`} {
		odd := func([]string, run.Options) (run.Result, error) { return okRun(out), nil }
		if got := read(odd, exists); !reflect.DeepEqual(got, nets.NetworkRead{Why: "not-json"}) {
			t.Errorf("%q: %+v", out, got)
		}
	}
	// As the TypeScript writes them.
	b, _ := json.Marshal(nets.NetworkRead{Why: "absent"})
	if string(b) != `{"ok":false,"why":"absent","detail":""}` {
		t.Errorf("%s", b)
	}
}

func TestRunningWithNoWorkingNetworkIsntLinked(t *testing.T) {
	state := func(s obj) nets.NetworkState {
		r, _ := tailscale(s)
		return read(r, exists).State
	}
	if s := state(obj{"BackendState": "Running", "Self": obj{"Online": true}, "Health": []string{}}); s.NotLinked {
		t.Error("linked expected")
	}
	if s := state(obj{"BackendState": "Running", "Self": obj{"Online": true}, "Health": []string{"some update is available"}}); s.NotLinked {
		t.Error("linked expected")
	}
	if s := state(obj{"BackendState": "Running", "Self": obj{"Online": false}}); !s.Running || !s.NotLinked {
		t.Errorf("%+v", s)
	}
	for _, h := range []string{"not connected to home DERP region 1", "Unable to connect to the Tailscale coordination server to synchronize the state of your tailnet.", "Tailscale cannot connect because the network is down.", "This network requires you to log in using your web browser."} {
		if s := state(obj{"BackendState": "Running", "Self": obj{"Online": true}, "Health": []string{h}}); !s.Running || !s.NotLinked {
			t.Errorf("%s: %+v", h, s)
		}
	}
}

func TestATailscaleAddressIs100_64_0_0_10(t *testing.T) {
	for _, a := range []string{"100.64.0.1", "100.127.255.254"} {
		if !nets.IsTailscaleAddress(a) {
			t.Error(a)
		}
	}
	for _, a := range []string{"100.63.0.1", "100.128.0.1", "10.0.0.1", "100.64.0.01", "100.64.0.256", "fd7a::1", "the-box", "", "100.64.0.1\n"} {
		if nets.IsTailscaleAddress(a) {
			t.Error(a)
		}
	}
}

// The CLI as a real process, run from inside a made-up app folder with status --json. It isn't Tailscale: a shell
// script that answers only that argv.
func TestTheCLIAsARealProcess(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "app")
	if err := os.MkdirAll(filepath.Join(dir, "Contents", "MacOS"), 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\n[ \"$*\" = \"status --json\" ] || exit 3\necho '{\"BackendState\":\"Running\",\"Peer\":{}}'\n"
	if err := os.WriteFile(filepath.Join(dir, "Contents", "MacOS", "Tailscale"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	got := nets.ReadTailnet(nets.TailnetDeps{Run: run.Real, App: dir})
	if want := (nets.NetworkRead{OK: true, State: nets.NetworkState{Running: true, State: "Running"}}); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
}

func network(r run.Runner, now func() int64, ex func(string) bool) nets.Network {
	return nets.TailscaleNetwork(nets.TailscaleDeps{TailnetDeps: nets.TailnetDeps{Run: r, App: app, Exists: ex}, Now: now})
}

func TestEncryptsBlocksTheTailnetInVMsAndAllowsOnlyTailnetAddresses(t *testing.T) {
	r, _ := tailscale(obj{})
	n := network(r, func() int64 { return 0 }, exists)
	if n.Provider() != "tailscale" || !n.Encrypts() || n.TLS() || !slices.Equal(n.VMBlock(), []string{"100.64.0.0/10"}) || !slices.Equal(nets.VMBlock(), []string{"100.64.0.0/10"}) {
		t.Error("provider")
	}
	if !n.Allows("100.64.0.2") || n.Allows("192.168.1.2") || n.Allows("127.0.0.1") {
		t.Error("allows")
	}
}

func TestNoAppIsAbsentNotAnError(t *testing.T) {
	r, _ := tailscale(obj{})
	n := network(r, func() int64 { return 0 }, absent)
	if n.Health() != nets.HealthAbsent {
		t.Error("health")
	}
	if got := n.Nearby(); !reflect.DeepEqual(got, nets.NetworkRead{Why: "absent"}) {
		t.Errorf("%+v", got)
	}
	if !strings.Contains(n.Setup(), "Tailscale") {
		t.Error(n.Setup())
	}
}

func TestALook(t *testing.T) {
	r, _ := tailscale(obj{"BackendState": "Running", "Self": obj{"ID": "nSelf01", "TailscaleIPs": []string{"100.64.0.7"}}, "Peer": obj{"a": peerOf(nil), "b": peerOf(obj{"ID": "nOff", "Online": false, "TailscaleIPs": []string{"100.64.0.9"}, "DNSName": "old."})}})
	n := network(r, func() int64 { return 0 }, exists)
	want := nets.Look{Up: true, Online: map[string]bool{"100.101.102.103": true, "100.64.0.9": false}, Names: map[string]string{"mac-b": "100.101.102.103", "old": "100.64.0.9"}}
	if got := n.Look(); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	if got, h := n.Listen(), n.Health(); !slices.Equal(got, []string{"100.64.0.7"}) || n.Reads() != 1 || h != nets.HealthUp {
		t.Errorf("%v %d %s", got, n.Reads(), h)
	}
	if !n.(nets.Carrier).Carries("100.64.0.9") || n.(nets.Carrier).Carries("100.64.0.99") {
		t.Error("carries")
	}
}

func TestANameHeldByTwoMachinesIsNobodys(t *testing.T) {
	s := nets.NetworkState{Machines: []nets.Node{{Name: "Mac-B", Address: "100.64.0.1"}, {Name: "mac-b", Address: "100.64.0.2"}, {Name: "solo", Address: "100.64.0.3"}, {Name: "gone"}}}
	if got := nets.NamesIn(s); !reflect.DeepEqual(got, map[string]string{"solo": "100.64.0.3"}) {
		t.Errorf("%v", got)
	}
}

func TestReadEveryFifteenSecondsOrAtOnceWhileInDoubt(t *testing.T) {
	var now int64
	running := true
	reads := 0
	r := func([]string, run.Options) (run.Result, error) {
		reads++
		if !running {
			one := 1
			return run.Result{Code: &one}, nil
		}
		return okRun(`{"BackendState":"Running","Self":{"TailscaleIPs":["100.64.0.7"]},"Peer":{}}`), nil
	}
	n := network(r, func() int64 { return now }, exists)
	n.Look()
	now += 14_999
	n.Look()
	if reads != 1 {
		t.Fatalf("reads %d", reads)
	}
	now += 1
	n.Look()
	if reads != 2 {
		t.Fatalf("reads %d", reads)
	}
	// A failed read isn't down: after the first, it is read every turn until three in a row have failed.
	running = false
	now += 15_000
	for i, want := range []bool{true, true, false} {
		if got := n.Look().Up; got != want || reads != 3+i {
			t.Errorf("read %d: up %v, %d reads", i, got, reads)
		}
	}
	// Down for good: back to the cadence.
	n.Look()
	if reads != 5 {
		t.Errorf("reads %d", reads)
	}
	held := nets.HeldUp(0)
	held.Up(true)
	for i, want := range []bool{true, true, false} {
		if got := held.Up(false); got != want {
			t.Errorf("read %d: %v", i, got)
		}
		if got := held.Doubt(); got != want {
			t.Errorf("doubt %d: %v", i, got)
		}
	}
	// Never up since it started: down at once.
	if nets.HeldUp(0).Up(false) {
		t.Error("never up")
	}
}
