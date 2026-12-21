package nets_test

import (
	"errors"
	"fmt"
	"net"
	"strings"
	"syscall"
	"testing"

	"github.com/seams-is/taskbox/go/internal/nets"
)

// macOS's Local Network permission on the direct path (lan.go), with a fake probe, resolver and clock: nothing is
// sent and no alert can show. The alert is brought up only by a dial the person started, after the line saying why;
// a first dial refused while they decide waits for their Allow and is tried once more. Nothing is taken as denied: a
// refusal once the permission is on is the other Mac's, and no Allow in time is said as likely.
// The tests of Add a Mac and taskbox pair through the CLI need the shell, and are not here.

const ip = "192.168.1.30"

func refused() error {
	return &nets.Failure{Code: "ECONNREFUSED", Msg: "Unable to connect. Is the computer able to access the url?"}
}

func direct4(ip string) bool { return strings.HasPrefix(ip, "192.168.") || ip == nets.MDNSGroup }

type opts struct {
	allow  bool
	after  int
	closed bool
	names  map[string]string
	probe  int64
}

// A fake macOS: the alert shows at the first probe; the person answers after `after` polls (or never). The other
// Mac answers once this process may reach it, unless it is closed (Add a Mac not open there).
type world struct {
	probes  []string
	slept   int64
	allowed bool
	dials   int
	t       int64
	lan     *nets.LocalNetwork
}

func newWorld(o opts) *world {
	w := &world{}
	polls := 0
	w.lan = nets.NewLocalNetwork(nets.LanDeps{
		Probe: func(ip string) bool {
			w.probes = append(w.probes, ip)
			w.t += o.probe
			if o.allow && polls >= o.after {
				w.allowed = true
			}
			return w.allowed
		},
		Sleep:   func(ms int64) { w.slept += ms; w.t += ms; polls++ },
		Now:     func() int64 { return w.t },
		Resolve: func(name string) string { return o.names[name] },
		Direct:  direct4,
	})
	return w
}

// dial is the dial itself: it goes once this process may reach the other Mac, unless that is closed.
func (w *world) dial(closed bool) func() error {
	return func() error {
		w.dials++
		if !w.allowed || closed {
			return refused()
		}
		return nil
	}
}

func code(err error) string {
	var f *nets.Failure
	if errors.As(err, &f) {
		return f.Code
	}
	return ""
}

func TestFirstTimeTheAlertIsBroughtUpBeforeTheDial(t *testing.T) {
	w := newWorld(opts{allow: true, after: 3})
	if got := w.lan.Line(); got != "To reach Macs on this network directly, taskbox needs macOS's Local Network permission: when macOS asks, choose Allow." {
		t.Errorf("%s", got)
	}
	if err := w.lan.DialTo(ip, w.dial(false), nil); err != nil {
		t.Fatal(err)
	}
	if w.probes[0] != ip || w.dials != 2 || w.slept != 3*nets.AllowPollMs || w.lan.State() != nets.LanAllowed || w.lan.Line() != "" {
		t.Errorf("%v %d %d %s", w.probes, w.dials, w.slept, w.lan.State())
	}
	// Allowed: no probe, no wait, ever again.
	probes := len(w.probes)
	if err := w.lan.DialTo(ip+":47821", w.dial(false), nil); err != nil || len(w.probes) != probes {
		t.Errorf("%v %d", err, len(w.probes))
	}
}

func TestThePermissionOnAndTheOtherMacRefusing(t *testing.T) {
	w := newWorld(opts{allow: true})
	err := w.lan.DialTo(ip, w.dial(true), nil)
	if code(err) != "LOCAL_NETWORK" || err.Error() != "192.168.1.30 refused the connection: open Add a Mac on that Mac too (it takes a pairing only while Add a Mac is open there), then try again." {
		t.Errorf("%v", err)
	}
	if w.dials != 2 || w.slept != nets.AllowPollMs || w.lan.State() != nets.LanUnknown {
		t.Errorf("%d %d %s", w.dials, w.slept, w.lan.State())
	}
}

func TestNoAllowWithinTheWaitSaysWhatIsLikely(t *testing.T) {
	w := newWorld(opts{})
	err := w.lan.DialTo(ip, w.dial(false), nil)
	if code(err) != "LOCAL_NETWORK" || err.Error() != "192.168.1.30 can't be reached yet, and macOS may not have let taskbox use the local network: if macOS asked, choose Allow; if you chose Don't Allow, turn taskbox on in System Settings > Privacy & Security > Local Network. Then try again." {
		t.Errorf("%v", err)
	}
	if w.slept != nets.AllowWaitMs || w.lan.State() != nets.LanUnknown || !strings.Contains(w.lan.Line(), "choose Allow") {
		t.Errorf("%d %s", w.slept, w.lan.State())
	}
	// Allowed later in System Settings: the next dial goes.
	w.allowed = true
	if err := w.lan.DialTo(ip, w.dial(false), nil); err != nil || w.lan.State() != nets.LanAllowed {
		t.Errorf("%v %s", err, w.lan.State())
	}
}

func TestTheWaitCountsRealTime(t *testing.T) {
	w := newWorld(opts{probe: 2_000})
	_ = w.lan.DialTo(ip, w.dial(false), nil)
	if w.t > nets.AllowWaitMs+3_000 {
		t.Errorf("%d", w.t)
	}
}

func TestATypedNameGoesTheSameWay(t *testing.T) {
	w := newWorld(opts{allow: true, names: map[string]string{"studio.local": ip}})
	if err := w.lan.DialTo("studio.local", w.dial(false), nil); err != nil || w.probes[0] != ip {
		t.Errorf("%v %v", err, w.probes)
	}
	// A .local that doesn't resolve goes by mDNS's group.
	y := newWorld(opts{allow: true, after: 1})
	n := 0
	err := y.lan.DialTo("studio.local", func() error {
		if n++; n == 1 {
			return &nets.Failure{Code: "ENOTFOUND", Msg: "getaddrinfo ENOTFOUND studio.local"}
		}
		return nil
	}, nil)
	if err != nil || y.probes[0] != nets.MDNSGroup || n != 2 || y.lan.State() != nets.LanAllowed {
		t.Errorf("%v %v %d %s", err, y.probes, n, y.lan.State())
	}
	// A tailnet name or address, or a name that resolves off the direct path, is dialled as it is: no probe.
	z := newWorld(opts{names: map[string]string{"mac-b": "100.64.0.2"}})
	z.allowed = true
	for _, to := range []string{"mac-b", "100.64.0.2", "nowhere"} {
		if err := z.lan.DialTo(to, z.dial(false), nil); err != nil {
			t.Error(to, err)
		}
	}
	if len(z.probes) != 0 {
		t.Errorf("%v", z.probes)
	}
}

func TestAnIPv6AddressWithBracketsAndAPortIsAnIP(t *testing.T) {
	w := newWorld(opts{})
	w.allowed = true
	if err := w.lan.DialTo("[fe80::1]:47821", w.dial(false), nil); err != nil || len(w.probes) != 0 {
		t.Errorf("%v %v", err, w.probes)
	}
}

func TestALocalNameThatNeverResolvesIsSaidAsThat(t *testing.T) {
	notFound := func() error { return &nets.Failure{Code: "ENOTFOUND", Msg: "getaddrinfo ENOTFOUND studoi.local"} }
	w := newWorld(opts{allow: true, after: 1})
	said := "Nothing on this network answers to studoi.local: check the name, and that the Mac is awake and on this network. Or type the address Add a Mac shows on it."
	err := w.lan.DialTo("studoi.local", notFound, nil)
	if code(err) != "LOCAL_NETWORK" || err.Error() != said {
		t.Errorf("%v", err)
	}
	// Allowed already: the same words, at once.
	if err := w.lan.DialTo("studoi.local", notFound, nil); err == nil || err.Error() != said {
		t.Errorf("%v", err)
	}
	// It resolved but nothing answered in time: the dial's own words, not a refusal.
	y := newWorld(opts{allow: true, after: 1})
	n := 0
	slow := errors.New("The operation timed out.")
	got := y.lan.DialTo("studio.local", func() error {
		if n++; n == 1 {
			return notFound()
		}
		return slow
	}, nil)
	if got != slow {
		t.Errorf("%v", got)
	}
	// Go's resolver says it as a DNSError.
	dns := &net.DNSError{Err: "no such host", Name: "studoi.local", IsNotFound: true}
	if !nets.NotFound(fmt.Errorf("dial: %w", dns)) || nets.NotFound(slow) || nets.NotFound(nil) {
		t.Error("NotFound")
	}
}

func TestTheWaitForAllowStopsWhenTheRequestIsClosed(t *testing.T) {
	w := newWorld(opts{})
	polls := 0
	err := w.lan.DialTo(ip, w.dial(false), func() bool { polls++; return polls > 2 })
	if code(err) != "LOCAL_NETWORK" || err.Error() != "Stopped waiting to reach 192.168.1.30: the request was closed. Try again from Add a Mac or taskbox pair." || w.slept != 3*nets.AllowPollMs {
		t.Errorf("%v %d", err, w.slept)
	}
}

func TestRetriedOnceOnlyATimeoutIsntThePermission(t *testing.T) {
	w := newWorld(opts{})
	slow := errors.New("The operation timed out.")
	if got := w.lan.DialTo(ip, func() error { return slow }, nil); got != slow || w.slept != 0 {
		t.Errorf("%v %d", got, w.slept)
	}
	for err, want := range map[error]bool{
		refused():                           true,
		&nets.Failure{Code: "EHOSTUNREACH"}: true,
		errors.New("connect EPERM 192.168.1.30:47821"): true,
		slow: false,
		nil:  false,
		// Go's own: the errno inside a dial's error.
		&net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}: true,
		&net.OpError{Op: "dial", Err: syscall.EHOSTUNREACH}: true,
		&net.OpError{Op: "dial", Err: syscall.ENETUNREACH}:  true,
		fmt.Errorf("dial: %w", syscall.EPERM):               true,
		&net.OpError{Op: "dial", Err: syscall.ETIMEDOUT}:    false,
	} {
		if got := nets.Blocked(err); got != want {
			t.Errorf("%v: %v", err, got)
		}
	}
}

// UDPProbe connects a socket and sends nothing: on loopback it connects.
func TestTheRealProbeConnectsWithoutSending(t *testing.T) {
	if !nets.UDPProbe("127.0.0.1") {
		t.Error("loopback")
	}
	if nets.UDPProbe("not an address") {
		t.Error("garbage")
	}
}
