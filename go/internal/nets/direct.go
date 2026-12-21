package nets

// The direct network provider (direct.ts): this machine's own addresses on the networks it is plugged into, and TLS
// with pinned keys (the peer package) to an address the person types or that pairing learned. Nothing in it is
// platform-specific: the interfaces as the OS lists them, TLS over TCP, SSHSIG-signed envelopes and pairing codes.
// It finds no one by itself: Nearby lists only what an enhancement found (Bonjour, bonjour.go), else nobody.

import (
	"net"
	"net/netip"
	"regexp"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// DirectVMBlock is nothing new for a job's VM to be kept from: Softnet passes only globally routable IPv4 and the
// vmnet gateway, the box's own addresses (where this listens) are blocked at the VM's start, and the listener never
// binds a VM bridge and refuses any address on one (Allows).
var DirectVMBlock = []string{}

// Interfaces that aren't a network the person is on: loopback, VPN tunnels (Tailscale's among them), VM and
// container bridges, Apple's peer-to-peer links (AWDL, low-latency WLAN), the iPhone USB link, and a Mac's own
// access point. Linux's names are here too.
var notLAN = regexp.MustCompile(`^(lo|utun|tun|tap|wg|ipsec|ppp|gif|stf|awdl|llw|anpi|ap\d|bridge|vmenet|vmnet|docker|br-|virbr|veth|tailscale|zt)`)

// Of those, the ones VMs and containers sit behind: no request from them is answered.
var vmBridge = regexp.MustCompile(`^(bridge|vmenet|vmnet|docker|br-|virbr|veth)`)

// Iface is one address of one interface, as Node's os.networkInterfaces() lists them: the interface's name, the
// address and its netmask (dotted, for IPv4), its family ("IPv4" or "IPv6"), and whether it is loopback.
type Iface struct {
	Name     string
	Address  string
	Netmask  string
	Family   string
	Internal bool
}

// SystemInterfaces is the OS's list now. As libuv does for Node, it skips an interface that isn't up and running,
// and an address that isn't IPv4 or IPv6.
func SystemInterfaces() []Iface {
	var out []Iface
	list, err := net.Interfaces()
	if err != nil {
		return nil
	}
	for _, i := range list {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagRunning == 0 {
			continue
		}
		addrs, err := i.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			n, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			f := Iface{Name: i.Name, Address: n.IP.String(), Internal: i.Flags&net.FlagLoopback != 0}
			if v4 := n.IP.To4(); v4 != nil {
				f.Family, f.Address, f.Netmask = "IPv4", v4.String(), net.IP(net.CIDRMask(ones(n.Mask, n.IP), 32)).String()
			} else {
				f.Family, f.Netmask = "IPv6", net.IP(n.Mask).String()
			}
			out = append(out, f)
		}
	}
	return out
}

// ones is a mask's length as an IPv4 one: Go may hold an IPv4 address's mask as 16 bytes.
func ones(m net.IPMask, ip net.IP) int {
	n, bits := m.Size()
	if bits == 128 && ip.To4() != nil {
		n -= 96
	}
	return max(n, 0)
}

// ip4 is a dotted IPv4 address as 32 bits; ok is false for anything else.
func ip4(s string) (uint32, bool) {
	a, err := netip.ParseAddr(s)
	if err != nil || !a.Is4() {
		return 0, false
	}
	b := a.As4()
	return uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3]), true
}

// Net is an address and the netmask of its subnet.
type Net struct{ Address, Netmask string }

func within(ip string, n Net) bool {
	a, ok1 := ip4(ip)
	b, ok2 := ip4(n.Address)
	m, ok3 := ip4(n.Netmask)
	return ok1 && ok2 && ok3 && a&m == b&m
}

// IsDirectAddress is an IPv4 address a machine can be at: written plainly, unicast, and not loopback, "this
// network" (0/8), or Tailscale's 100.64/10 (that one is Tailscale's, never direct).
func IsDirectAddress(ip string) bool {
	a, ok := ip4(ip)
	if !ok {
		return false
	}
	for _, o := range strings.Split(ip, ".") {
		if len(o) > 1 && o[0] == '0' {
			return false
		}
	}
	first, second := a>>24, a>>16&255
	return first != 0 && first != 127 && first < 224 && !(first == 100 && second >= 64 && second <= 127)
}

// LAN is this machine's addresses on its networks, and the VM bridges' subnets, as the OS lists them now. LANs are
// the subnets those addresses are on, the only ones answered; Names are their interfaces (Bonjour advertises there).
type LAN struct {
	Addresses []string
	LANs      []Net
	Bridges   []Net
	Names     []string
}

func has(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

// LanOf reads a list of interfaces as the direct path does.
func LanOf(ifs []Iface) LAN {
	var l LAN
	for _, a := range ifs {
		if a.Family != "IPv4" || a.Internal {
			continue
		}
		if vmBridge.MatchString(a.Name) {
			l.Bridges = append(l.Bridges, Net{a.Address, a.Netmask})
			// Not link-local (169.254/16): a self-assigned address, as a Thunderbolt or USB link takes, isn't a network.
		} else if !notLAN.MatchString(a.Name) && IsDirectAddress(a.Address) && !strings.HasPrefix(a.Address, "169.254.") && !has(l.Addresses, a.Address) {
			l.Addresses = append(l.Addresses, a.Address)
			l.LANs = append(l.LANs, Net{a.Address, a.Netmask})
			if !has(l.Names, a.Name) {
				l.Names = append(l.Names, a.Name)
			}
		}
	}
	return l
}

// AnswersIn is whom the listener answers: another machine on a network this one is directly on, read now. Never
// this Mac itself (a job or app here reaching its own address), never a VM bridge, never a routed or public source.
func AnswersIn(l LAN, ip string) bool {
	if !IsDirectAddress(ip) || has(l.Addresses, ip) {
		return false
	}
	for _, b := range l.Bridges {
		if within(ip, b) {
			return false
		}
	}
	for _, n := range l.LANs {
		if within(ip, n) {
			return true
		}
	}
	return false
}

// DirectDeps: Interfaces is the OS's list (SystemInterfaces when nil); Now is for the per-turn read the listener
// answers by (tests: a fake clock); Found is the machines an enhancement found (Bonjour): those at an address keep
// takes are listed by Nearby.
type DirectDeps struct {
	Interfaces func() []Iface
	Now        func() int64
	Found      func(keep func(ip string) bool) []Node
}

// AnswersEveryMs: the interfaces the listener answers by are read at most once a turn, however many requests come.
const AnswersEveryMs = 5_000

// Direct is the direct network.
type Direct struct {
	d         DirectDeps
	mu        sync.Mutex
	last      *LAN
	reads     int
	answering *answering
}

type answering struct {
	at  int64
	lan LAN
}

// DirectNetwork is the direct network over the interfaces d gives.
func DirectNetwork(d DirectDeps) *Direct {
	if d.Interfaces == nil {
		d.Interfaces = SystemInterfaces
	}
	if d.Now == nil {
		d.Now = realNow
	}
	return &Direct{d: d}
}

func (n *Direct) Provider() string  { return "direct" }
func (n *Direct) Encrypts() bool    { return true }
func (n *Direct) TLS() bool         { return true }
func (n *Direct) VMBlock() []string { return DirectVMBlock }

// read is the interfaces now, kept as the last read.
func (n *Direct) read() LAN {
	l := LanOf(n.d.Interfaces())
	n.mu.Lock()
	defer n.mu.Unlock()
	n.reads++
	n.last = &l
	return l
}

func (n *Direct) lastOrRead() LAN {
	n.mu.Lock()
	l := n.last
	n.mu.Unlock()
	if l != nil {
		return *l
	}
	return n.read()
}

// Allows is dialled: any direct address but one behind a VM bridge, as the interfaces were at the last read.
func (n *Direct) Allows(ip string) bool {
	if !IsDirectAddress(ip) {
		return false
	}
	for _, b := range n.lastOrRead().Bridges {
		if within(ip, b) {
			return false
		}
	}
	return true
}

// Answers is answered: only the networks this machine is directly on, as read within the last turn.
func (n *Direct) Answers(ip string) bool {
	t := n.d.Now()
	n.mu.Lock()
	a := n.answering
	n.mu.Unlock()
	if a == nil || t-a.at >= AnswersEveryMs {
		a = &answering{t, LanOf(n.d.Interfaces())}
		n.mu.Lock()
		n.answering = a
		n.mu.Unlock()
	}
	return AnswersIn(a.lan, ip)
}

// Listen is read each time the listener follows it (each turn): the OS's own list, in process.
func (n *Direct) Listen() []string { return n.read().Addresses }

func (n *Direct) Reads() int { n.mu.Lock(); defer n.mu.Unlock(); return n.reads }

// Interfaces are the LAN interfaces this machine is on, as last read (Bonjour advertises on those only).
func (n *Direct) Interfaces() []string { return n.lastOrRead().Names }

// Look: always up, as there is no service to sign in to. With no address of its own it isn't linked, so once
// nothing answers for a while this machine says it is offline, never Tailscale's sign-in.
func (n *Direct) Look() Look {
	return Look{Up: true, NotLinked: len(n.read().Addresses) == 0, Online: map[string]bool{}}
}

// Nearby lists the found machines only on a network this machine is directly on, as the interfaces are now: never a
// VM bridge.
func (n *Direct) Nearby() NetworkRead {
	l := n.read()
	var machines []Node
	if n.d.Found != nil {
		machines = n.d.Found(func(ip string) bool { return AnswersIn(l, ip) })
	}
	s := NetworkState{Running: true, State: copy.Say("direct.state"), Machines: machines, Local: true}
	if len(l.Addresses) > 0 {
		s.Self = l.Addresses[0]
	}
	return NetworkRead{OK: true, State: s}
}

func (n *Direct) Health() Health {
	if len(n.read().Addresses) > 0 {
		return HealthUp
	}
	return HealthNotUp
}

func (n *Direct) Setup() string { return copy.Say("direct.setup") }
