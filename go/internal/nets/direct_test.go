package nets_test

import (
	"reflect"
	"slices"
	"testing"

	"github.com/seams-is/taskbox/go/internal/nets"
)

// The direct network (direct.ts) and which network a paired machine needs (host.ts merged), over a fake list of
// interfaces.

func nic(name, address string, internal bool, netmask string) nets.Iface {
	return nets.Iface{Name: name, Address: address, Netmask: netmask, Family: "IPv4", Internal: internal}
}

// A Mac on Wi-Fi and Ethernet, with loopback, Tailscale's tunnel, a VM bridge, AWDL and an IPv6-only link.
func ifs() []nets.Iface {
	return []nets.Iface{
		nic("lo0", "127.0.0.1", true, "255.255.255.0"),
		nic("en0", "192.168.1.20", false, "255.255.255.0"),
		nic("en1", "10.0.0.5", false, "255.255.255.0"),
		nic("utun4", "100.64.0.1", false, "255.255.255.0"),
		nic("bridge100", "192.168.64.1", false, "255.255.255.0"),
		nic("awdl0", "169.254.9.9", false, "255.255.255.0"),
		{Name: "en5", Address: "fe80::1", Netmask: "ffff:ffff:ffff:ffff::", Family: "IPv6"},
	}
}

func direct(list func() []nets.Iface) *nets.Direct {
	return nets.DirectNetwork(nets.DirectDeps{Interfaces: list})
}

func TestListensOnTheLANAddressesOnly(t *testing.T) {
	n := direct(ifs)
	if got := n.Listen(); !slices.Equal(got, []string{"192.168.1.20", "10.0.0.5"}) {
		t.Errorf("%v", got)
	}
	if n.Provider() != "direct" || !n.TLS() || !n.Encrypts() {
		t.Error("provider")
	}
}

func TestDialsAMachineOnANetworkItCanRouteTo(t *testing.T) {
	n := direct(ifs)
	for _, ip := range []string{"192.168.1.30", "10.1.2.3", "172.16.0.9", "169.254.1.2", "100.63.255.255"} {
		if !n.Allows(ip) {
			t.Error(ip)
		}
	}
	for _, ip := range []string{"100.64.0.2", "100.127.255.1", "127.0.0.1", "0.0.0.0", "224.0.0.251", "255.255.255.255", "192.168.64.5", "192.168.1.020", "fe80::1", "mac-b", "::ffff:192.168.1.30"} {
		if n.Allows(ip) {
			t.Error(ip)
		}
	}
	// No two providers take one address: each address has one network, so one wire.
	ts := network(nil, nil, absent)
	for _, ip := range []string{"100.64.0.2", "192.168.1.30"} {
		got, ok := nets.NetworkOf([]nets.Network{ts, n}, ip)
		want := "direct"
		if ip[:4] == "100." {
			want = "tailscale"
		}
		if !ok || got.Provider() != want {
			t.Error(ip)
		}
	}
	if _, ok := nets.NetworkOf([]nets.Network{ts, n}, "mac-b"); ok {
		t.Error("a name has no network")
	}
}

func TestAnswersOnlyAnotherMachineOnANetworkThisOneIsOn(t *testing.T) {
	n := direct(ifs)
	for _, ip := range []string{"192.168.1.30", "192.168.1.254", "10.0.0.9"} {
		if !n.Answers(ip) {
			t.Error(ip)
		}
	}
	// Public, another private network it routes to, this Mac's own addresses, Tailscale, a VM bridge, AWDL, loopback.
	for _, ip := range []string{"203.0.113.7", "8.8.8.8", "172.16.0.9", "10.1.2.3", "192.168.2.30", "192.168.1.20", "10.0.0.5", "100.64.0.2", "192.168.64.5", "169.254.9.10", "127.0.0.1"} {
		if n.Answers(ip) {
			t.Error(ip)
		}
	}
	// A network joined later is answered from the next turn: the interfaces are read at most once a turn.
	list := ifs()
	var now int64
	m := nets.DirectNetwork(nets.DirectDeps{Interfaces: func() []nets.Iface { return list }, Now: func() int64 { return now }})
	if m.Answers("172.20.0.9") {
		t.Error("before")
	}
	list = append(ifs(), nic("en7", "172.20.0.2", false, "255.255.255.0"))
	now += nets.AnswersEveryMs
	if !m.Answers("172.20.0.9") {
		t.Error("after")
	}
	uplink := nets.LanOf([]nets.Iface{nic("en0", "203.0.113.2", false, "255.255.255.252")}) // a /30: its one other end
	if !nets.AnswersIn(uplink, "203.0.113.1") || nets.AnswersIn(uplink, "203.0.113.7") {
		t.Error("/30")
	}
}

func TestFindsNobodyByItselfAlwaysUpAndNotLinkedWithNoAddress(t *testing.T) {
	n := direct(ifs)
	want := nets.NetworkRead{OK: true, State: nets.NetworkState{Running: true, State: "direct", Local: true, Self: "192.168.1.20"}}
	if got := n.Nearby(); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	if got := n.Look(); !reflect.DeepEqual(got, nets.Look{Up: true, Online: map[string]bool{}}) {
		t.Errorf("%+v", got)
	}
	off := direct(func() []nets.Iface { return []nets.Iface{nic("lo0", "127.0.0.1", true, "255.0.0.0")} })
	if got := off.Look(); !reflect.DeepEqual(got, nets.Look{Up: true, NotLinked: true, Online: map[string]bool{}}) || len(off.Listen()) != 0 || off.Health() != nets.HealthNotUp {
		t.Errorf("%+v", got)
	}
	if n.Health() != nets.HealthUp {
		t.Error("up")
	}
}

func TestVMsStayOffTheListener(t *testing.T) {
	n := direct(ifs)
	if len(nets.DirectVMBlock) != 0 || !slices.Equal(nets.VMBlock(), []string{nets.TailnetRange}) {
		t.Error("the direct path adds no range: Softnet passes only global addresses")
	}
	// A VM's source address (vmnet's bridge subnet) is never answered, even if a public LAN address appeared on this
	// machine after the VM started.
	if got := nets.LanOf(ifs()).Bridges; !reflect.DeepEqual(got, []nets.Net{{Address: "192.168.64.1", Netmask: "255.255.255.0"}}) {
		t.Errorf("%v", got)
	}
	if n.Allows("192.168.64.2") {
		t.Error("allows")
	}
}

func TestLinkLocalIsNeitherListenedOnNorShownAndTheInterfacesAreReadOncePerTurn(t *testing.T) {
	got := nets.LanOf([]nets.Iface{nic("en0", "169.254.3.4", false, "255.255.0.0"), nic("en1", "192.168.1.20", false, "255.255.255.0")}).Addresses
	if !slices.Equal(got, []string{"192.168.1.20"}) {
		t.Errorf("%v", got)
	}
	reads := 0
	var now int64
	n := nets.DirectNetwork(nets.DirectDeps{Interfaces: func() []nets.Iface { reads++; return ifs() }, Now: func() int64 { return now }})
	for i := 0; i < 100; i++ {
		n.Answers("192.168.1.100")
	}
	if reads != 1 {
		t.Errorf("reads %d", reads)
	}
	now += nets.AnswersEveryMs
	n.Answers("192.168.1.30")
	if reads != 2 || n.Answers("169.254.9.10") {
		t.Errorf("reads %d", reads)
	}
}

func TestNearbyListsTheMacsFoundOnANetworkItIsOn(t *testing.T) {
	found := []nets.Node{
		{ID: "bonjour:mac-b", Online: true, Address: "192.168.1.30", Name: "mac-b", OS: "taskbox"},
		{ID: "bonjour:vm", Online: true, Address: "192.168.64.9", Name: "vm", OS: "taskbox"},
		{ID: "bonjour:far", Online: true, Address: "172.16.0.9", Name: "far", OS: "taskbox"},
	}
	n := nets.DirectNetwork(nets.DirectDeps{Interfaces: ifs, Found: func(keep func(string) bool) []nets.Node {
		var out []nets.Node
		for _, m := range found {
			if keep(m.Address) {
				out = append(out, m)
			}
		}
		return out
	}})
	r := n.Nearby()
	if len(r.State.Machines) != 1 || r.State.Machines[0].Name != "mac-b" || !r.State.Local {
		t.Errorf("%+v", r)
	}
	if got := n.Interfaces(); !slices.Equal(got, []string{"en0", "en1"}) {
		t.Errorf("%v", got)
	}
}

func TestTheRealInterfaceListHasLoopback(t *testing.T) {
	loop := false
	for _, i := range nets.SystemInterfaces() {
		if i.Address == "127.0.0.1" {
			loop = i.Internal && i.Family == "IPv4" && i.Netmask == "255.0.0.0"
		}
	}
	if !loop {
		t.Error("127.0.0.1 should be internal IPv4 with netmask 255.0.0.0")
	}
}

// Which network a paired machine needs.

func look(up bool, notLinked bool) nets.Look {
	return nets.Look{Up: up, NotLinked: notLinked, Online: map[string]bool{}}
}

func pairedNets() []nets.Network {
	return []nets.Network{network(nil, nil, absent), direct(ifs)}
}

func ts(address string) nets.PairedAt  { return nets.PairedAt{Address: address} }
func lan(address string) nets.PairedAt { return nets.PairedAt{Address: address, Direct: true} }

func TestPairedOverTailscaleWithItDown(t *testing.T) {
	for _, at := range []string{"100.64.0.2", "mac-b"} { // a MagicDNS name too
		got := nets.Merged(pairedNets(), []nets.Look{look(false, false), look(true, false)}, []nets.PairedAt{ts(at)})
		if got.Up || !got.TailscaleDown {
			t.Errorf("%s: %+v", at, got)
		}
	}
}

func TestPairedOnlyDirectlyTailscaleIsNeverAskedFor(t *testing.T) {
	got := nets.Merged(pairedNets(), []nets.Look{look(false, false), look(true, false)}, []nets.PairedAt{lan("192.168.1.30")})
	if want := (nets.MergedLook{Look: nets.Look{Up: true, Online: map[string]bool{}}}); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	got = nets.Merged(pairedNets(), []nets.Look{look(false, false), look(true, true)}, []nets.PairedAt{lan("192.168.1.30")})
	if want := (nets.MergedLook{Look: nets.Look{Up: true, NotLinked: true, Online: map[string]bool{}}}); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	// Its certificate was pinned at pairing: a name, or an address in Tailscale's range, is still the direct path.
	for _, at := range []string{"studio.local", "studio", "100.64.1.1"} {
		got := nets.Merged(pairedNets(), []nets.Look{look(false, false), look(true, false)}, []nets.PairedAt{lan(at)})
		if want := (nets.MergedLook{Look: nets.Look{Up: true, Online: map[string]bool{}}}); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %+v", at, got)
		}
	}
}

func TestPairedBothWays(t *testing.T) {
	got := nets.Merged(pairedNets(), []nets.Look{look(false, false), look(true, false)}, []nets.PairedAt{ts("100.64.0.2"), lan("192.168.1.30")})
	if !got.Up || !got.TailscaleDown {
		t.Errorf("%+v", got)
	}
}

func TestNobodyPairedMeansEveryNetworkCounts(t *testing.T) {
	l := nets.Look{Up: true, Online: map[string]bool{"100.64.0.2": true}, Names: map[string]string{"mac-b": "100.64.0.2"}}
	got := nets.Merged(pairedNets(), []nets.Look{look(false, false), l}, nil)
	if !got.Up || got.TailscaleDown || !reflect.DeepEqual(got.Names, l.Names) || !got.Online["100.64.0.2"] {
		t.Errorf("%+v", got)
	}
}
