package nets

// macOS's Local Network permission (Apple TN3179), on the direct path only: Tailscale's tunnel isn't a local
// network, so it never asks there. macOS asks once, the first time taskbox reaches a machine on the local network,
// and that first connection fails at once. So taskbox asks only when the person starts it, from Add a Mac or taskbox
// pair: the macs reply carries one line saying why macOS will ask (Line), and the first dial there connects a UDP
// socket to the Mac being added (TN3179: that brings up the alert, with no traffic). A dial refused while the person
// decides waits for their Allow, then is tried once more. A background dial (to a Mac already paired) never goes
// through here, so it never raises the alert.
// What it knows is only what this process saw: a dial that went means allowed. TN3179 gives a BSD socket no way to
// tell a denial from the other Mac refusing, so taskbox never says "denied" from a refusal: it says what is likely.

import (
	"errors"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// How long a refused first dial waits for the person's Allow, and how often it looks.
const (
	AllowWaitMs = 60_000
	AllowPollMs = 1_000
	ProbeMs     = 2_000
)

// MDNSGroup is mDNS's IPv4 group (RFC 6762): what resolving a .local name reaches, so the probe for a name that
// didn't resolve.
const MDNSGroup = "224.0.0.251"

const mdnsPort = 5353

// Failure is an error with a code, as the TypeScript's errors carry theirs: a dial's own (a Go error wrapping
// ECONNREFUSED, say) or the Local Network ones below, whose Code is LocalNetworkCode.
type Failure struct {
	Code string
	Msg  string
}

func (f *Failure) Error() string { return f.Msg }

// LocalNetworkCode is the code of a refusal said in taskbox's own words (lan.go's four).
const LocalNetworkCode = "LOCAL_NETWORK"

// What a refusal on the direct path looks like: refused at once, or no route (the spike: Bun says ECONNREFUSED).
var blockedRe = regexp.MustCompile(`(?i)refused|EPERM|EHOSTUNREACH|ENETUNREACH|no route`)

// Blocked says whether an error is a refusal. Where the TypeScript reads Node's error code and message, Go reads
// the errno inside the error (ECONNREFUSED, EPERM, EHOSTUNREACH, ENETUNREACH, which Go words as "connection
// refused", "operation not permitted", "no route to host", "network is unreachable") and the same words in the
// message, as a fake's or another runtime's errors have them.
func Blocked(err error) bool {
	if err == nil {
		return false
	}
	for _, e := range []error{syscall.ECONNREFUSED, syscall.EPERM, syscall.EHOSTUNREACH, syscall.ENETUNREACH} {
		if errors.Is(err, e) {
			return true
		}
	}
	return blockedRe.MatchString(codeOf(err) + " " + err.Error())
}

// A name that didn't resolve (getaddrinfo's ENOTFOUND, or Bun's DNS words): a typo, or a Mac asleep or away.
var notFoundRe = regexp.MustCompile(`(?i)ENOTFOUND|EAI_NONAME|EAI_AGAIN|getaddrinfo|DNS`)

// NotFound says whether an error is a name that didn't resolve. Go's resolver says it as a *net.DNSError ("no such
// host"), which is where Node has getaddrinfo's codes; the same words in a message count too.
func NotFound(err error) bool {
	if err == nil {
		return false
	}
	var dns *net.DNSError
	return errors.As(err, &dns) || notFoundRe.MatchString(codeOf(err)+" "+err.Error())
}

// codeOf is an error's Code, where it has one.
func codeOf(err error) string {
	var f *Failure
	if errors.As(err, &f) {
		return f.Code
	}
	return ""
}

// CodeOf is an error's Code ("LOCAL_NETWORK" for one of lan.go's), or "".
func CodeOf(err error) string { return codeOf(err) }

// LanState is "unknown" or "allowed".
type LanState string

const (
	LanUnknown LanState = "unknown"
	LanAllowed LanState = "allowed"
)

// LanDeps is what a dial waits on. Probe is a UDP socket connected to ip (no datagram): true if macOS let this
// process connect it. Resolve is a name to its IPv4 address, or "" when it doesn't resolve. Direct is whether an
// address is on the direct path (the direct network allows it): only those go through the permission.
type LanDeps struct {
	Probe   func(ip string) bool
	Sleep   func(ms int64)
	Now     func() int64
	Resolve func(name string) string
	Direct  func(ip string) bool
}

func fail(id, address string) error {
	return &Failure{Code: LocalNetworkCode, Msg: copy.Say(id, "address", address)}
}

// LocalNetwork is what a dial the person started goes through.
type LocalNetwork struct {
	d    LanDeps
	mu   sync.Mutex
	seen LanState
}

func NewLocalNetwork(d LanDeps) *LocalNetwork { return &LocalNetwork{d: d, seen: LanUnknown} }

func (l *LocalNetwork) State() LanState {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.seen
}

func (l *LocalNetwork) allow() { l.mu.Lock(); l.seen = LanAllowed; l.mu.Unlock() }

// Line is the one Add a Mac and taskbox pair show beside the direct path, before macOS's alert can show. "" once a
// dial from this process went.
func (l *LocalNetwork) Line() string {
	if l.State() == LanAllowed {
		return ""
	}
	return copy.Say("lan.why")
}

var (
	bracketed = regexp.MustCompile(`^\[(.*)\](:\d+)?$`)
	withPort  = regexp.MustCompile(`^([^:]+):\d+$`)
	dotLocal  = regexp.MustCompile(`(?i)\.local\.?$`)
)

func isIP(s string) bool { _, err := netip.ParseAddr(s); return err == nil }

// DialTo is a dial the person started, to address. On the direct path it goes through the permission: an IP as it
// is; a name by the address it resolves to; a .local name that doesn't resolve by mDNS's group, as resolving it
// needs the permission too. Anything else is dialled as it is. cancelled: the person stopped asking (the request's
// connection closed): the wait for Allow ends there (nil: never).
func (l *LocalNetwork) DialTo(address string, do func() error, cancelled func() bool) error {
	h := withPort.ReplaceAllString(bracketed.ReplaceAllString(address, "$1"), "$1")
	if isIP(h) {
		if l.d.Direct(h) {
			return l.Dial(h, address, do, Blocked, cancelled)
		}
		return do()
	}
	if ip := l.d.Resolve(h); ip != "" {
		if l.d.Direct(ip) {
			return l.Dial(ip, address, do, Blocked, cancelled)
		}
		return do()
	}
	if !dotLocal.MatchString(h) {
		return do()
	}
	// Unresolved, it may be the permission (resolving .local needs it too) or no such Mac: a name still not found
	// once a probe went is said as that (a typo, or a Mac asleep or away), never as a refusal.
	err := l.Dial(MDNSGroup, address, do, func(e error) bool { return Blocked(e) || NotFound(e) }, cancelled)
	if err != nil && NotFound(err) {
		return fail("lan.no-name", address)
	}
	return err
}

// Dial: until a dial from here has gone, the alert is brought up first (a UDP socket connected to target). A dial
// refused then waits for the person's Allow (a connect that goes) and is tried once more; refused again, the
// permission is on and the other Mac refused. No Allow within the wait says what to do, and the next dial waits
// again: nothing is taken as denied for good.
// waits is what failure of the first dial may be the permission, and so waits for Allow (nil: Blocked). Once a probe
// went, only a refusal is said as one (lan.not-open); any other failure is the dial's own.
func (l *LocalNetwork) Dial(target, address string, do func() error, waits func(error) bool, cancelled func() bool) error {
	if waits == nil {
		waits = Blocked
	}
	if cancelled == nil {
		cancelled = func() bool { return false }
	}
	if l.State() == LanAllowed {
		return do()
	}
	l.d.Probe(target)
	err := do()
	if err == nil {
		l.allow()
		return nil
	}
	if !waits(err) {
		return err
	}
	for end := l.d.Now() + AllowWaitMs; l.d.Now() < end; {
		l.d.Sleep(AllowPollMs)
		if cancelled() {
			return fail("lan.stopped", address)
		}
		if !l.d.Probe(target) {
			continue
		}
		if err := do(); err != nil {
			if !Blocked(err) {
				return err
			}
			return fail("lan.not-open", address)
		}
		l.allow()
		return nil
	}
	return fail("lan.no-answer", address)
}

// UDPProbe is the real probe: a UDP socket connected to target, closed at once; nothing is sent (TN3179). A
// multicast group is mDNS's port, anything else the Mac's taskbox port. Go's connect on a UDP socket is the same
// connect(2) call.
func UDPProbe(target string) bool {
	port := peer.PeerPort
	if target == MDNSGroup {
		port = mdnsPort
	}
	c, err := net.DialTimeout("udp4", net.JoinHostPort(target, strconv.Itoa(port)), ProbeMs*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}
